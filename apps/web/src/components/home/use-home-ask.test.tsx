import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter, useNavigate } from "react-router";
import i18n from "@/i18n";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { useHomeAsk } from "./use-home-ask";

const mocks = vi.hoisted(() => ({ create: vi.fn(), load: vi.fn() }));
vi.mock("@/lib/chat-chunk", () => ({ loadChatChunk: mocks.load, prefetchChatChunk: () => undefined }));

type Options = { question: string; stillWanted: () => boolean };

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function setup(path = "/") {
  const queryClient = new QueryClient();
  const holder: ChatHolder = createChatHolder("alice");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <ChatHolderContext.Provider value={holder}>
        <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
      </ChatHolderContext.Provider>
    </QueryClientProvider>
  );
  const view = renderHook(() => ({ ask: useHomeAsk(), navigate: useNavigate() }), { wrapper });
  return { ...view, queryClient, holder };
}

const options = (call = 0) => mocks.create.mock.calls[call]![1] as Options;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mocks.create.mockReset();
  mocks.load.mockReset();
  mocks.create.mockResolvedValue({ ok: true, id: "c1", opened: true });
  mocks.load.mockImplementation(() => Promise.resolve({ createAndOpenConversation: mocks.create }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useHomeAsk", () => {
  it("does nothing for a blank question", async () => {
    const { result } = setup();
    act(() => result.current.ask.setText("  \n "));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(mocks.load).not.toHaveBeenCalled();
    expect(result.current.ask.phase).toBe("idle");
  });

  it("starts a conversation with the trimmed question, the holder and the query client", async () => {
    const { result, holder, queryClient } = setup();
    act(() => result.current.ask.setText("  What did we decide?  "));
    act(() => result.current.ask.send());
    expect(result.current.ask.phase).toBe("preparing");
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const [ctx, o] = mocks.create.mock.calls[0] as [{ holder: ChatHolder; queryClient: QueryClient; navigate: unknown }, Options];
    expect(ctx.holder).toBe(holder);
    expect(ctx.queryClient).toBe(queryClient);
    expect(typeof ctx.navigate).toBe("function");
    expect(o.question).toBe("What did we decide?");
  });

  it("a second send in the same tick starts nothing more", async () => {
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => {
      result.current.ask.send();
      result.current.ask.send();
    });
    await act(async () => {});
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("stays preparing until the start ends, then clears the box", async () => {
    const start = deferred<unknown>();
    mocks.create.mockReturnValue(start.promise);
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(result.current.ask.phase).toBe("preparing");
    await act(async () => start.resolve({ ok: true, id: "c1", opened: true }));
    expect(result.current.ask.phase).toBe("idle");
    expect(result.current.ask.text).toBe("");
    expect(result.current.ask.message).toBeNull();
  });

  it("leaves preparing when the conversation was made but not opened (the question is its draft)", async () => {
    mocks.create.mockResolvedValue({ ok: true, id: "c1", opened: false });
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(result.current.ask.phase).toBe("idle");
    expect(result.current.ask.text).toBe("");
  });

  it("a refused start keeps the text and shows the sentence it returned, until the next send", async () => {
    mocks.create.mockResolvedValueOnce({ ok: false, code: "chat_busy", message: "Wait for it to finish." });
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(result.current.ask.phase).toBe("idle");
    expect(result.current.ask.text).toBe("Q");
    expect(result.current.ask.message).toBe("Wait for it to finish.");
    act(() => result.current.ask.send());
    expect(result.current.ask.message).toBeNull();
    await act(async () => {});
  });

  it("a chat chunk that can't be loaded gives the fallback sentence, and the next send tries to load it again", async () => {
    mocks.load.mockRejectedValueOnce(new Error("chunk"));
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(result.current.ask.phase).toBe("idle");
    expect(result.current.ask.text).toBe("Q");
    expect(result.current.ask.message).toBe(i18n.t("errors.fallback"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("still wants the conversation only while the home page is shown at its own address", async () => {
    const start = deferred<unknown>();
    mocks.create.mockReturnValue(start.promise);
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(options().stillWanted()).toBe(true);
    act(() => void result.current.navigate("/groups/g1"));
    expect(options().stillWanted()).toBe(false);
    act(() => void result.current.navigate("/"));
    expect(options().stillWanted()).toBe(true);
    await act(async () => start.resolve({ ok: true, id: "c1", opened: true }));
  });

  it("no longer wants the conversation once the page is gone", async () => {
    const start = deferred<unknown>();
    mocks.create.mockReturnValue(start.promise);
    const { result, unmount } = setup();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    unmount();
    expect(options().stillWanted()).toBe(false);
    await act(async () => start.resolve({ ok: true, id: "c1", opened: false }));
  });
});

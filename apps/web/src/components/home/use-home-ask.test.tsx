import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MemoryRouter, NavigationType, useNavigate } from "react-router";
import type { ChatStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chatKeys } from "@/api/ai-chat-status";
import { ChatHolderContext, createChatHolder, type ChatHolder } from "@/lib/chat-holder";
import { RealLocationContext } from "@/lib/real-location";
import { useHomeAsk, type HomeAskOutcome, type HomeAskRun } from "./use-home-ask";

const mocks = vi.hoisted(() => ({ create: vi.fn(), load: vi.fn() }));
vi.mock("@/lib/chat-chunk", () => ({ loadChatChunk: mocks.load, prefetchChatChunk: () => undefined }));

type Options = { question: string; referencesOnly?: boolean; writeMode?: string; stillWanted: () => boolean };

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

const ALL_BY_DEFAULT: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const LIMITED_BY_DEFAULT: ChatStatusDto = { ...ALL_BY_DEFAULT, referencesOnlyByDefault: true };

function setup(path = "/", status = ALL_BY_DEFAULT) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(chatKeys.status("alice"), status);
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

  it("on another address that shows the home page, still wants it until the address changes", async () => {
    const start = deferred<unknown>();
    mocks.create.mockReturnValue(start.promise);
    const { result } = setup("/groups");
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(options().stillWanted()).toBe(true);
    act(() => void result.current.navigate("/"));
    expect(options().stillWanted()).toBe(false);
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

describe("useHomeAsk: where the new conversation looks", () => {
  const sendOne = async (result: ReturnType<typeof setup>["result"]) => {
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
  };

  it("default off: the start says all notes, or references only after switching", async () => {
    const { result } = setup();
    expect(result.current.ask.referencesOnly).toBe(false);
    await sendOne(result);
    act(() => result.current.ask.setReferencesOnly(true));
    await sendOne(result);
    expect([options(0).referencesOnly, options(1).referencesOnly]).toEqual([false, true]);
  });

  it("default on: the start says references only, or all notes after switching", async () => {
    const { result } = setup("/", LIMITED_BY_DEFAULT);
    expect(result.current.ask).toMatchObject({ referencesOnly: true });
    await sendOne(result);
    act(() => result.current.ask.setReferencesOnly(false));
    await sendOne(result);
    expect([options(0).referencesOnly, options(1).referencesOnly]).toEqual([true, false]);
  });

  it("a default changed while the page is up counts until something is chosen", async () => {
    const { result, queryClient } = setup();
    act(() => void queryClient.setQueryData(chatKeys.status("alice"), LIMITED_BY_DEFAULT));
    await waitFor(() => expect(result.current.ask).toMatchObject({ referencesOnly: true }));
    act(() => result.current.ask.setReferencesOnly(false));
    act(() => void queryClient.setQueryData(chatKeys.status("alice"), { ...LIMITED_BY_DEFAULT }));
    expect(result.current.ask).toMatchObject({ referencesOnly: false });
  });

  it("a choice stays when the default changes under it", async () => {
    const { result, queryClient } = setup();
    act(() => result.current.ask.setReferencesOnly(true));
    act(() => void queryClient.setQueryData(chatKeys.status("alice"), LIMITED_BY_DEFAULT));
    await act(async () => {});
    act(() => void queryClient.setQueryData(chatKeys.status("alice"), ALL_BY_DEFAULT));
    await act(async () => {});
    expect(result.current.ask.referencesOnly).toBe(true);
  });

  it("the choice is forgotten after a start, and kept after one that failed", async () => {
    mocks.create.mockResolvedValueOnce({ ok: false, code: "chat_busy", message: "Wait." });
    const { result } = setup("/", LIMITED_BY_DEFAULT);
    act(() => result.current.ask.setReferencesOnly(false));
    await sendOne(result);
    expect(result.current.ask.referencesOnly).toBe(false);
    await sendOne(result);
    expect(result.current.ask.referencesOnly).toBe(true);
  });
});

describe("useHomeAsk: how the new conversation writes notes", () => {
  const WRITING: ChatStatusDto = { ...ALL_BY_DEFAULT, writing: { mode: "custom", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true } };
  const sendOne = async (result: ReturnType<typeof setup>["result"]) => {
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
  };

  it("starts at the person's default; a choice counts for the next start, survives a failed one and is forgotten after", async () => {
    const { result } = setup("/", WRITING);
    expect(result.current.ask.writeMode).toBe("custom");
    act(() => result.current.ask.setWriteMode("auto"));
    mocks.create.mockResolvedValueOnce({ ok: false, code: "internal", message: "No." });
    await sendOne(result);
    expect(result.current.ask.writeMode).toBe("auto");
    await sendOne(result);
    expect(result.current.ask.writeMode).toBe("custom");
    await sendOne(result);
    expect([0, 1, 2].map((i) => options(i).writeMode)).toEqual(["auto", "auto", "custom"]);
  });

  it("a server that can't write notes gets no mode", async () => {
    const { result } = setup();
    act(() => result.current.ask.setWriteMode("auto"));
    expect(result.current.ask.writeMode).toBeUndefined();
    await sendOne(result);
    expect(options().writeMode).toBeUndefined();
  });
});

describe("useHomeAsk: a start from +", () => {
  it("a settings, group or admin dialog opened over home counts as having left it", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(chatKeys.status("alice"), ALL_BY_DEFAULT);
    const holder: ChatHolder = createChatHolder("alice");
    const real = { location: { pathname: "/settings/account", search: "", hash: "", state: null, key: "real" }, navigationType: NavigationType.Push };
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={holder}>
          <RealLocationContext.Provider value={real}>
            <MemoryRouter initialEntries={["/"]}>{children}</MemoryRouter>
          </RealLocationContext.Provider>
        </ChatHolderContext.Provider>
      </QueryClientProvider>
    );
    const { result } = renderHook(() => useHomeAsk(), { wrapper });
    let handle!: HomeAskRun;
    act(() => {
      void result.current.run("uploading", (r) => {
        handle = r;
        return new Promise<HomeAskOutcome>(() => {});
      });
    });
    expect(handle.stillWanted()).toBe(false);
  });

  it("runs one start at a time: while it runs, Send and a second start are refused", async () => {
    const done = deferred<HomeAskOutcome>();
    const { result } = setup();
    let first: Promise<HomeAskOutcome> | null = null;
    act(() => {
      first = result.current.ask.run("uploading", () => done.promise);
    });
    expect(first).not.toBeNull();
    expect(result.current.ask.phase).toBe("uploading");
    let second: Promise<HomeAskOutcome> | null | undefined;
    act(() => {
      second = result.current.ask.run("preparing", () => Promise.resolve({ ok: true }));
    });
    expect(second).toBeNull();
    act(() => result.current.ask.setText("Q"));
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(mocks.load).not.toHaveBeenCalled();
    await act(async () => done.resolve({ ok: false, message: null }));
    expect(result.current.ask.phase).toBe("idle");
    act(() => result.current.ask.send());
    await act(async () => {});
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it("reads the text as it is when asked, and moves from uploading to preparing when told", async () => {
    const done = deferred<HomeAskOutcome>();
    const { result } = setup();
    let run!: HomeAskRun;
    act(() => result.current.ask.setText("What"));
    act(() => {
      result.current.ask.run("uploading", (r) => {
        run = r;
        return done.promise;
      });
    });
    act(() => result.current.ask.setText("What is in it?"));
    expect(run.text()).toBe("What is in it?");
    expect(run.stillWanted()).toBe(true);
    act(() => run.setPhase("preparing"));
    expect(result.current.ask.phase).toBe("preparing");
    await act(async () => done.resolve({ ok: true }));
    expect(result.current.ask.phase).toBe("idle");
    expect(result.current.ask.text).toBe("");
  });

  it("a failed start keeps the text and shows its line; one without a line shows nothing; one that throws shows the fallback", async () => {
    const { result } = setup();
    act(() => result.current.ask.setText("Q"));
    await act(async () => void result.current.ask.run("uploading", () => Promise.resolve({ ok: false, message: "a.pdf: too big" })));
    expect(result.current.ask.message).toBe("a.pdf: too big");
    expect(result.current.ask.text).toBe("Q");
    await act(async () => void result.current.ask.run("uploading", () => Promise.resolve({ ok: false, message: null })));
    expect(result.current.ask.message).toBeNull();
    await act(async () => void result.current.ask.run("preparing", () => Promise.reject(new Error("x"))));
    expect(result.current.ask.message).toBe(i18n.t("errors.fallback"));
    expect(result.current.ask.phase).toBe("idle");
    expect(result.current.ask.text).toBe("Q");
  });
});

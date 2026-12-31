import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatConversationDto, ChatEndCode, ChatMessageDto, ChatMessageStatus, ChatNoteDto, ChatStatusDto, ChatSummaryDto, ChatToolDisplay, ChatUsageDto, ChatWriteMode } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { createChatHolder } from "@/lib/chat-holder";
import { ChatSendFail, type ChatCondenseResult, type ChatStreamEvent, type fetchConversation, type streamChatCondense, type streamChatQuestion } from "./chat-api";
import { createChatStore, getChatStore, showsUnread } from "./store";

const CID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const UMID = "33333333-3333-4333-8333-333333333333";
const AMID = "44444444-4444-4444-8444-444444444444";

type StreamOptions = Parameters<typeof streamChatQuestion>[0];
interface StreamCall {
  conversationId: string;
  question: string;
  referencesOnly: boolean | undefined;
  writeMode: ChatWriteMode | undefined;
  edits: true | undefined;
  noteId: string | undefined;
  signal: AbortSignal;
  emit(event: ChatStreamEvent): void;
  finish(result?: "ended" | "closed"): void;
  fail(err: unknown): void;
}

function fakeStream() {
  const calls: StreamCall[] = [];
  const fn = vi.fn(
    (o: StreamOptions) =>
      new Promise<"ended" | "closed">((resolve, reject) => {
        o.signal.addEventListener("abort", () => reject(o.signal.reason));
        calls.push({
          conversationId: o.conversationId,
          question: o.question,
          referencesOnly: o.referencesOnly,
          writeMode: o.writeMode,
          edits: o.edits,
          noteId: o.noteId,
          signal: o.signal,
          emit: (event) => o.onEvent(event),
          finish: (result = "ended") => resolve(result),
          fail: reject,
        });
      }),
  );
  return { fn, calls };
}

const conversationEvent = (userMessageId = UMID): ChatStreamEvent => ({ type: "conversation", data: { id: CID, title: "Q", userMessageId } });
const delta = (step: number, text: string): ChatStreamEvent => ({ type: "delta", data: { step, text } });
const tool = (step: number, display: ChatToolDisplay): ChatStreamEvent => ({ type: "tool", data: { step, display } });
const endEvent = (status: ChatMessageStatus, code?: ChatEndCode, messageId: string | null = AMID): ChatStreamEvent => ({
  type: "end",
  data: code === undefined ? { status, messageId } : { status, code, messageId },
});
const SEARCH: ChatToolDisplay = { kind: "search", query: "plan", count: 2 };

function message(id: string, role: "user" | "assistant", text: string, status: ChatMessageStatus = "complete"): ChatMessageDto {
  return { id, role, text, status, createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 };
}

function conversation(messages: ChatMessageDto[]): ChatConversationDto {
  return { id: CID, title: "Q", referencesOnly: false, messages };
}

const STORED = message(AMID, "assistant", "Stored part", "stopped");
const WITH_ANSWER = conversation([
  message("u0", "user", "Earlier"),
  message("a0", "assistant", "Earlier answer"),
  message(UMID, "user", "Q"),
  STORED,
]);
const WITHOUT_ANSWER = conversation([message("u0", "user", "Earlier"), message("a0", "assistant", "Earlier answer"), message(UMID, "user", "Q")]);

const busy = () => new ChatSendFail(409, "chat_busy", "busy");

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

interface CondenseCall {
  conversationId: string;
  signal: AbortSignal;
  activity(): void;
  finish(result: ChatCondenseResult | "closed"): void;
  fail(err: unknown): void;
}

function fakeCondense() {
  const calls: CondenseCall[] = [];
  const fn = vi.fn(
    (o: Parameters<typeof streamChatCondense>[0]) =>
      new Promise<ChatCondenseResult | "closed">((resolve, reject) => {
        o.signal.addEventListener("abort", () => reject(o.signal.reason));
        calls.push({ conversationId: o.conversationId, signal: o.signal, activity: o.onActivity, finish: resolve, fail: reject });
      }),
  );
  return { fn, calls };
}

function setup() {
  const queryClient = new QueryClient();
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  const s = fakeStream();
  const fetchOne = vi.fn<typeof fetchConversation>(() => Promise.resolve(WITHOUT_ANSWER));
  const sleep = vi.fn((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const c = fakeCondense();
  const store = createChatStore({ userId: "u1", queryClient, stream: s.fn, condense: c.fn, fetchConversation: fetchOne, sleep });
  const invalidatedKeys = () => invalidate.mock.calls.map((c) => c[0]?.queryKey);
  return { store, queryClient, calls: s.calls, condenses: c.calls, stream: s.fn, fetchOne, sleep, invalidatedKeys };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("events", () => {
  it("keeps what the model was last heard doing and when: activity and text move it, a finished read doesn't", async () => {
    const { store, calls } = setup();
    const running = () => store.getSnapshot().runningById[CID]!;
    const t0 = performance.now();
    store.ask(CID, "Q");
    expect(running()).toMatchObject({ startedAt: t0, activity: null });
    await settle();
    calls[0]!.emit(conversationEvent());
    expect(running().activity).toBeNull();
    expect(running().reportsActivity).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    calls[0]!.emit({ type: "activity", data: { state: "reading" } });
    expect(running().activity).toEqual({ state: "reading", at: t0 + 2_000 });
    expect(running().reportsActivity).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    calls[0]!.emit({ type: "tool", data: { step: 1, display: { kind: "list", count: 5 } } });
    expect(running().activity).toEqual({ state: "reading", at: t0 + 2_000 });
    calls[0]!.emit({ type: "activity", data: { state: "thinking" } });
    calls[0]!.emit({ type: "activity", data: { state: "thinking" } });
    expect(running().activity).toEqual({ state: "thinking", at: t0 + 3_000 });
    expect(running().steps).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    calls[0]!.emit(delta(2, "Hi"));
    expect(running().activity).toEqual({ state: "writing", at: t0 + 4_000 });
    expect(running().startedAt).toBe(t0);
  });

  it("each event updates the snapshot in order, and the end takes the run out of the running ones", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    const first = store.getSnapshot();
    expect(first.runningById[CID]).toMatchObject({ conversationId: CID, question: "Q", phase: "sending", userMessageId: null, end: null });
    expect(first.runningIds).toEqual([CID]);
    expect(first.runs[CID]?.[0]).toBe(first.runningById[CID]);
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ conversationId: CID, question: "Q" });

    calls[0]!.emit(conversationEvent());
    expect(store.getSnapshot().runningById[CID]).toMatchObject({ phase: "streaming", userMessageId: UMID });
    calls[0]!.emit(delta(1, "Hel"));
    calls[0]!.emit(delta(1, "lo"));
    expect(store.getSnapshot().runningById[CID]?.steps).toEqual([{ step: 1, text: "Hello", tools: [] }]);
    expect(store.getSnapshot().runs[CID]?.[0]).toBe(store.getSnapshot().runningById[CID]);

    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    const done = store.getSnapshot();
    expect(done.runningById).toEqual({});
    expect(done.runningIds).toEqual([]);
    const run = done.runs[CID]?.[0];
    expect(run?.phase).toBe("done");
    expect(run?.end).toEqual({ status: "complete", messageId: AMID });
    expect(run?.end && "code" in run.end).toBe(false);
  });

  it("a quiet gap between two deltas (a keep-alive the client drops) leaves the same snapshot", async () => {
    const a = setup();
    a.store.ask(CID, "Q");
    await settle();
    a.calls[0]!.emit(conversationEvent());
    a.calls[0]!.emit(delta(1, "One "));
    await vi.advanceTimersByTimeAsync(15_000);
    a.calls[0]!.emit(delta(1, "two"));

    const b = setup();
    b.store.ask(CID, "Q");
    await settle();
    b.calls[0]!.emit(conversationEvent());
    b.calls[0]!.emit(delta(1, "One "));
    b.calls[0]!.emit(delta(1, "two"));

    const withoutClock = ({ runningById, runs, ...rest }: ReturnType<typeof a.store.getSnapshot>) => {
      const { startedAt: _startedAt, activity, ...run } = runningById[CID]!;
      expect(runs).toEqual({ [CID]: [runningById[CID]] });
      return { ...rest, ...run, state: activity?.state };
    };
    expect(withoutClock(a.store.getSnapshot())).toEqual(withoutClock(b.store.getSnapshot()));
  });

  it("a step with a tool is kept apart from the last step, which has none", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(delta(1, "Looking it up"));
    calls[0]!.emit(tool(1, SEARCH));
    calls[0]!.emit(delta(2, "The answer"));
    expect(store.getSnapshot().runningById[CID]?.steps).toEqual([
      { step: 1, text: "Looking it up", tools: [SEARCH] },
      { step: 2, text: "The answer", tools: [] },
    ]);
  });

  it("the conversation event invalidates the list so the new title shows", async () => {
    const { store, calls, invalidatedKeys } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    expect(invalidatedKeys()).toContainEqual(chatKeys.conversations("u1"));
  });

  it("a complete end invalidates the content and the list and reads nothing itself", async () => {
    const { store, calls, fetchOne, invalidatedKeys } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    expect(invalidatedKeys()).toContainEqual(chatKeys.conversation("u1", CID));
    expect(invalidatedKeys()).toContainEqual(chatKeys.conversations("u1"));
    expect(fetchOne).not.toHaveBeenCalled();
  });

  it("an end that isn't complete reads the conversation once and keeps the answer right after the question", async () => {
    const { store, calls, fetchOne, queryClient } = setup();
    fetchOne.mockResolvedValue(WITH_ANSWER);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(delta(1, "Partial"));
    calls[0]!.emit(endEvent("stopped", "step_limit"));
    calls[0]!.finish("ended");
    await settle();
    expect(fetchOne).toHaveBeenCalledTimes(1);
    expect(fetchOne.mock.calls[0]![0]).toBe(CID);
    const run = store.getSnapshot().runs[CID]?.[0];
    expect(run?.stored).toEqual(STORED);
    expect(run?.end).toEqual({ status: "stopped", code: "step_limit", messageId: AMID });
    expect(queryClient.getQueryData(chatKeys.conversation("u1", CID))).toEqual(WITH_ANSWER);
  });

  it("save_failed reads nothing and keeps the streamed text", async () => {
    const { store, calls, fetchOne } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(delta(1, "Streamed"));
    calls[0]!.emit(endEvent("error", "save_failed", null));
    calls[0]!.finish("ended");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchOne).not.toHaveBeenCalled();
    const run = store.getSnapshot().runs[CID]?.[0];
    expect(run?.end).toEqual({ status: "error", code: "save_failed", messageId: null });
    expect(run?.steps).toEqual([{ step: 1, text: "Streamed", tools: [] }]);
    expect(run?.stored).toBeNull();
  });
});

describe("stop", () => {
  it("marks the run stopped at once, keeps its steps, aborts the request and frees the slot", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(delta(1, "So far"));
    store.stop(CID);
    const snap = store.getSnapshot();
    expect(snap.runningIds).toEqual([]);
    const run = snap.runs[CID]?.[0];
    expect(run?.phase).toBe("done");
    expect(run?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
    expect(run?.steps).toEqual([{ step: 1, text: "So far", tools: [] }]);
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  it("frames that still arrive after a stop are ignored", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    calls[0]!.emit(delta(1, "late"));
    calls[0]!.emit(endEvent("complete"));
    expect(store.getSnapshot().runs[CID]?.[0]?.steps).toEqual([]);
    expect(store.getSnapshot().runs[CID]?.[0]?.end?.status).toBe("stopped");
  });

  it("reads again until the stored message appears: none on the first two reads, there on the third", async () => {
    const { store, calls, fetchOne, queryClient } = setup();
    fetchOne.mockResolvedValueOnce(WITHOUT_ANSWER).mockResolvedValueOnce(WITHOUT_ANSWER).mockResolvedValue(WITH_ANSWER);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await settle();
    expect(fetchOne).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchOne).toHaveBeenCalledTimes(3);
    const run = store.getSnapshot().runs[CID]?.[0];
    expect(run?.stored).toEqual(STORED);
    expect(run?.end?.messageId).toBeNull();
    expect(queryClient.getQueryData(chatKeys.conversation("u1", CID))).toEqual(WITH_ANSWER);
  });

  it("gives up quietly after five reads without the message", async () => {
    const { store, calls, fetchOne } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await vi.advanceTimersByTimeAsync(4000);
    expect(fetchOne).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchOne).toHaveBeenCalledTimes(5);
    const run = store.getSnapshot().runs[CID]?.[0];
    expect(run?.stored).toBeNull();
    expect(run?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
  });

  it("a failed read counts as one of the five", async () => {
    const { store, calls, fetchOne } = setup();
    fetchOne.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(WITH_ANSWER);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().runs[CID]?.[0]?.stored).toEqual(STORED);
  });

  it("a stop before the server took the question keeps the draft, leaves no run and rereads the content", async () => {
    const { store, fetchOne, invalidatedKeys } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    store.stop(CID);
    await vi.advanceTimersByTimeAsync(10_000);
    const snap = store.getSnapshot();
    expect(snap.runningIds).toEqual([]);
    expect(snap.runs[CID]).toBeUndefined();
    expect(snap.drafts[CID]).toBe("Q");
    expect(snap.sendError[CID]).toBeUndefined();
    expect(fetchOne).not.toHaveBeenCalled();
    expect(invalidatedKeys()).toContainEqual(chatKeys.conversation("u1", CID));
  });

  it("a stream that closes before any event keeps the draft and shows internal", async () => {
    const { store, calls, invalidatedKeys } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    calls[0]!.finish("closed");
    await settle();
    const snap = store.getSnapshot();
    expect(snap.runningIds).toEqual([]);
    expect(snap.runs[CID]).toBeUndefined();
    expect(snap.drafts[CID]).toBe("Q");
    expect(snap.sendError[CID]).toEqual({ code: "internal" });
    expect(invalidatedKeys()).toContainEqual(chatKeys.conversation("u1", CID));
  });

  it("a stream that closes without an end is handled as a stop, reads included", async () => {
    const { store, calls, fetchOne } = setup();
    fetchOne.mockResolvedValue(WITH_ANSWER);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(delta(1, "Partial"));
    calls[0]!.finish("closed");
    await settle();
    const run = store.getSnapshot().runs[CID]?.[0];
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(run?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
    expect(run?.steps).toEqual([{ step: 1, text: "Partial", tools: [] }]);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    expect(run?.stored).toEqual(STORED);
  });

  it("a stream that breaks after it was accepted is handled as a stop", async () => {
    const { store, calls, fetchOne } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.fail(new TypeError("network"));
    await settle();
    expect(store.getSnapshot().runs[CID]?.[0]?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
    expect(store.getSnapshot().sendError[CID]).toBeUndefined();
    expect(fetchOne).toHaveBeenCalledTimes(1);
  });

  it("a question can be asked right after a stop", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    store.ask(CID, "Again");
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.question).toBe("Again");
    expect(store.getSnapshot().runningById[CID]?.question).toBe("Again");
    expect(store.getSnapshot().runs[CID]?.map((r) => r.question)).toEqual(["Q", "Again"]);
  });
});

describe("chat_busy right after a stop", () => {
  async function stopped() {
    const t = setup();
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.store.stop(CID);
    t.fetchOne.mockResolvedValue(WITH_ANSWER);
    await settle();
    return t;
  }

  it("sends again a second later; two 409s then a success leave no error", async () => {
    const { store, calls } = await stopped();
    store.ask(CID, "Again");
    await settle();
    calls[1]!.fail(busy());
    await settle();
    expect(store.getSnapshot().runningById[CID]?.phase).toBe("sending");
    expect(store.getSnapshot().sendError[CID]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    calls[2]!.fail(busy());
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(4);
    calls[3]!.emit(conversationEvent("55555555-5555-4555-8555-555555555555"));
    calls[3]!.emit(endEvent("complete"));
    calls[3]!.finish("ended");
    await settle();
    expect(store.getSnapshot().sendError[CID]).toBeUndefined();
    expect(store.getSnapshot().runs[CID]?.map((r) => r.question)).toEqual(["Q", "Again"]);
  });

  it("five 409s in a row show chat_busy after exactly five sends", async () => {
    const { store, calls } = await stopped();
    store.setDraft(CID, "Again");
    store.ask(CID, "Again");
    for (let i = 1; i <= 5; i++) {
      await settle();
      calls[i]!.fail(busy());
      await vi.advanceTimersByTimeAsync(1000);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(6);
    const snap = store.getSnapshot();
    expect(snap.sendError[CID]).toEqual({ code: "chat_busy" });
    expect(snap.runningIds).toEqual([]);
    expect(snap.drafts[CID]).toBe("Again");
  });

  it("after an end there is no retry: a 409 is shown after one send", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    store.ask(CID, "Again");
    await settle();
    calls[1]!.fail(busy());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "chat_busy" });
  });

  it("a stop during the resends leaves only the first, stopped question", async () => {
    const { store, calls } = await stopped();
    store.setDraft(CID, "Again");
    store.ask(CID, "Again");
    await settle();
    calls[1]!.fail(busy());
    await settle();
    store.stop(CID);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().runs[CID]?.map((r) => r.question)).toEqual(["Q"]);
    expect(store.getSnapshot().drafts[CID]).toBe("Again");
    expect(store.getSnapshot().runningIds).toEqual([]);
  });

  it("once a question asked after the stop is accepted, a later 409 there is shown at once", async () => {
    const { store, calls } = await stopped();
    store.ask(CID, "Again");
    await settle();
    calls[1]!.emit(conversationEvent("55555555-5555-4555-8555-555555555555"));
    calls[1]!.emit(endEvent("complete"));
    calls[1]!.finish("ended");
    await settle();
    store.ask(CID, "Third");
    await settle();
    calls[2]!.fail(busy());
    await settle();
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "chat_busy" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(3);
  });

  it("a 409 on another conversation than the stopped one is shown at once", async () => {
    const { store, calls } = await stopped();
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[1]!.fail(busy());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().sendError[OTHER]).toEqual({ code: "chat_busy" });
  });
});

describe("chat_answering_limit right after a stop in this tab", () => {
  const atLimit = () => new ChatSendFail(409, "chat_answering_limit", "limit");

  async function stopped() {
    const t = setup();
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.store.stop(CID);
    t.fetchOne.mockResolvedValue(WITH_ANSWER);
    await settle();
    return t;
  }

  it("a question in another conversation is sent again a second later, and goes through once the server frees the slot", async () => {
    const { store, calls, sleep } = await stopped();
    store.setDraft(OTHER, "Elsewhere");
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[1]!.fail(atLimit());
    await settle();
    expect(store.getSnapshot().runningById[OTHER]?.phase).toBe("sending");
    expect(store.getSnapshot().sendError[OTHER]).toBeUndefined();
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sleep).toHaveBeenCalledWith(1000);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.conversationId).toBe(OTHER);
    calls[2]!.emit(conversationEvent("55555555-5555-4555-8555-555555555555"));
    expect(store.getSnapshot().runningIds).toEqual([OTHER]);
    expect(store.getSnapshot().drafts[OTHER]).toBeUndefined();
    expect(store.getSnapshot().sendError[OTHER]).toBeUndefined();
  });

  it("five refusals in a row show chat_answering_limit after exactly five sends", async () => {
    const { store, calls } = await stopped();
    store.setDraft(OTHER, "Elsewhere");
    store.ask(OTHER, "Elsewhere");
    for (let i = 1; i <= 5; i++) {
      await settle();
      calls[i]!.fail(atLimit());
      await vi.advanceTimersByTimeAsync(1000);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(6);
    expect(store.getSnapshot().sendError[OTHER]).toEqual({ code: "chat_answering_limit" });
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(store.getSnapshot().drafts[OTHER]).toBe("Elsewhere");
  });

  it("with no stop in this tab the refusal is shown after one send, also while another question runs or after one ended", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[1]!.fail(atLimit());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().sendError[OTHER]).toEqual({ code: "chat_answering_limit" });

    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[2]!.fail(atLimit());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(3);
    expect(store.getSnapshot().sendError[OTHER]).toEqual({ code: "chat_answering_limit" });
  });

  it("a question accepted in a third conversation meanwhile doesn't free the stopped one's slot", async () => {
    const { store, calls } = await stopped();
    const THIRD = "66666666-6666-4666-8666-666666666666";
    store.ask(THIRD, "Third");
    await settle();
    calls[1]!.emit(conversationEvent("55555555-5555-4555-8555-555555555555"));
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[2]!.fail(atLimit());
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(4);
    expect(calls[3]!.conversationId).toBe(OTHER);
    expect(store.getSnapshot().sendError[OTHER]).toBeUndefined();
  });

  it("a stop more than a few seconds ago doesn't count", async () => {
    const { store, calls } = await stopped();
    await vi.advanceTimersByTimeAsync(60_000);
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[1]!.fail(atLimit());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().sendError[OTHER]).toEqual({ code: "chat_answering_limit" });
  });
});

describe("several conversations at once", () => {
  const THIRD = "66666666-6666-4666-8666-666666666666";

  async function twoRunning() {
    const t = setup();
    t.store.ask(CID, "First");
    t.store.ask(OTHER, "Second");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.calls[1]!.emit(conversationEvent("55555555-5555-4555-8555-555555555555"));
    return t;
  }

  it("two conversations stream at once, each into its own run, and both end", async () => {
    const { store, calls } = await twoRunning();
    expect(calls.map((c) => c.conversationId)).toEqual([CID, OTHER]);
    calls[0]!.emit(delta(1, "One"));
    calls[1]!.emit(delta(1, "Two"));
    calls[0]!.emit(delta(1, " more"));
    expect(store.getSnapshot().runningIds).toEqual([CID, OTHER]);
    expect(store.getSnapshot().runningById[CID]?.steps).toEqual([{ step: 1, text: "One more", tools: [] }]);
    expect(store.getSnapshot().runningById[OTHER]?.steps).toEqual([{ step: 1, text: "Two", tools: [] }]);

    calls[1]!.emit(endEvent("complete", undefined, "a-other"));
    calls[1]!.finish("ended");
    await settle();
    expect(store.getSnapshot().runningIds).toEqual([CID]);
    expect(store.getSnapshot().runs[OTHER]?.[0]?.end).toEqual({ status: "complete", messageId: "a-other" });

    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    const snap = store.getSnapshot();
    expect(snap.runningIds).toEqual([]);
    expect(snap.runningById).toEqual({});
    expect(snap.runs[CID]?.[0]?.end).toEqual({ status: "complete", messageId: AMID });
    expect(snap.runs[CID]?.[0]?.steps).toEqual([{ step: 1, text: "One more", tools: [] }]);
    expect(snap.runs[OTHER]?.[0]?.steps).toEqual([{ step: 1, text: "Two", tools: [] }]);
  });

  it("a second question in a conversation that is running sends nothing and gives that conversation chat_busy", async () => {
    const { store, calls } = await twoRunning();
    const running = store.getSnapshot().runningById[CID];
    store.ask(CID, "Again");
    await settle();
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "chat_busy" });
    expect(store.getSnapshot().sendError[OTHER]).toBeUndefined();
    expect(store.getSnapshot().runningById[CID]).toBe(running);
    expect(store.getSnapshot().runs[CID]?.map((r) => r.question)).toEqual(["First"]);
  });

  it("stop(id) stops only that conversation's question", async () => {
    const { store, calls } = await twoRunning();
    store.stop(OTHER);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(store.getSnapshot().runningIds).toEqual([CID]);
    expect(store.getSnapshot().runs[OTHER]?.[0]?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
    calls[0]!.emit(delta(1, "Still answering"));
    expect(store.getSnapshot().runningById[CID]?.steps).toEqual([{ step: 1, text: "Still answering", tools: [] }]);
    store.stop(THIRD);
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(store.getSnapshot().runningIds).toEqual([CID]);
  });

  it("stop(id) before the server took that question withdraws only it", async () => {
    const { store, calls } = await twoRunning();
    store.ask(THIRD, "Third");
    await settle();
    store.stop(THIRD);
    expect(calls[2]!.signal.aborted).toBe(true);
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(calls[1]!.signal.aborted).toBe(false);
    expect(store.getSnapshot().runningIds).toEqual([CID, OTHER]);
    expect(store.getSnapshot().runs[THIRD]).toBeUndefined();
  });

  it("abortRunning stops every question of the tab", async () => {
    const { store, calls, fetchOne } = await twoRunning();
    store.ask(THIRD, "Third");
    await settle();
    store.abortRunning();
    expect(calls.map((c) => c.signal.aborted)).toEqual([true, true, true]);
    const snap = store.getSnapshot();
    expect(snap.runningIds).toEqual([]);
    expect(snap.runningById).toEqual({});
    expect(snap.runs[CID]?.[0]?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
    expect(snap.runs[OTHER]?.[0]?.end).toEqual({ status: "stopped", code: "aborted", messageId: null });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchOne).not.toHaveBeenCalled();
  });

  it("forgetConversation aborts only that conversation's question", async () => {
    const { store, calls } = await twoRunning();
    store.forgetConversation(OTHER);
    expect(calls[1]!.signal.aborted).toBe(true);
    expect(calls[0]!.signal.aborted).toBe(false);
    expect(store.getSnapshot().runningIds).toEqual([CID]);
    expect(store.getSnapshot().runs[OTHER]).toBeUndefined();
    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    expect(store.getSnapshot().runs[CID]?.[0]?.end).toEqual({ status: "complete", messageId: AMID });
    expect(store.getSnapshot().runningIds).toEqual([]);
  });

  it("runningIds keeps its identity while answers stream and changes only when a conversation starts or stops running", async () => {
    const { store, calls } = setup();
    const none = store.getSnapshot().runningIds;
    store.ask(CID, "First");
    const one = store.getSnapshot().runningIds;
    expect(one).toEqual([CID]);
    expect(one).not.toBe(none);
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(delta(1, "Part"));
    calls[0]!.emit(tool(1, SEARCH));
    store.setDraft(OTHER, "typing");
    store.ask(CID, "Again");
    expect(store.getSnapshot().runningIds).toBe(one);

    store.ask(OTHER, "Second");
    const two = store.getSnapshot().runningIds;
    expect(two).toEqual([CID, OTHER]);
    await settle();
    calls[1]!.emit(conversationEvent("55555555-5555-4555-8555-555555555555"));
    calls[1]!.emit(delta(1, "x"));
    calls[0]!.emit(delta(1, " more"));
    expect(store.getSnapshot().runningIds).toBe(two);

    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    const after = store.getSnapshot().runningIds;
    expect(after).toEqual([OTHER]);
    expect(after).not.toBe(two);
    store.stop(OTHER);
    expect(store.getSnapshot().runningIds).toEqual([]);
  });
});

describe("drafts and send errors", () => {
  it("an accepted send clears the draft", async () => {
    const { store, calls } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    expect(store.getSnapshot().drafts[CID]).toBe("Q");
    calls[0]!.emit(conversationEvent());
    expect(store.getSnapshot().drafts[CID]).toBeUndefined();
  });

  it.each([
    [400, "invalid_body"],
    [409, "conversation_full"],
    [409, "chat_busy"],
    [429, "too_many_requests"],
  ])("a %i %s keeps the draft and drops the run", async (status, code) => {
    const { store, calls, invalidatedKeys } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    calls[0]!.fail(new ChatSendFail(status, code, "refused"));
    await settle();
    const snap = store.getSnapshot();
    expect(snap.drafts[CID]).toBe("Q");
    expect(snap.sendError[CID]).toEqual({ code });
    expect(snap.runningIds).toEqual([]);
    expect(snap.runs[CID]).toBeUndefined();
    expect(invalidatedKeys()).not.toContainEqual(chatKeys.status("u1"));
  });

  it("a 409 chat_answering_limit keeps the draft and the conversations the server lists (#738)", async () => {
    const { store, calls } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    const fail = new ChatSendFail(409, "chat_answering_limit", "limit");
    fail.answering = [{ id: OTHER, title: "Trip plan" }];
    calls[0]!.fail(fail);
    await settle();
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "chat_answering_limit", answering: [{ id: OTHER, title: "Trip plan" }] });
    expect(store.getSnapshot().drafts[CID]).toBe("Q");
    expect(store.getSnapshot().runningIds).toEqual([]);
  });

  it("a 404 clears the draft and invalidates the content and the status", async () => {
    const { store, calls, invalidatedKeys } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    calls[0]!.fail(new ChatSendFail(404, "not_found", "gone"));
    await settle();
    expect(store.getSnapshot().drafts[CID]).toBeUndefined();
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "not_found" });
    expect(invalidatedKeys()).toContainEqual(chatKeys.conversation("u1", CID));
    expect(invalidatedKeys()).toContainEqual(chatKeys.status("u1"));
  });

  it("a 503 ai_chat_unavailable keeps the reason and the draft and invalidates the status", async () => {
    const { store, calls, invalidatedKeys } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    const fail = new ChatSendFail(503, "ai_chat_unavailable", "off");
    fail.reason = "not_checked";
    calls[0]!.fail(fail);
    await settle();
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "ai_chat_unavailable", reason: "not_checked" });
    expect(store.getSnapshot().drafts[CID]).toBe("Q");
    expect(invalidatedKeys()).toContainEqual(chatKeys.status("u1"));
  });

  it("a request that fails before any response counts as internal", async () => {
    const { store, calls } = setup();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    await settle();
    calls[0]!.fail(new TypeError("Failed to fetch"));
    await settle();
    expect(store.getSnapshot().sendError[CID]).toEqual({ code: "internal" });
    expect(store.getSnapshot().drafts[CID]).toBe("Q");
    expect(store.getSnapshot().runs[CID]).toBeUndefined();
  });

  it("a send error is cleared by the next edit and by the next send", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.fail(new ChatSendFail(429, "too_many_requests", "slow down"));
    await settle();
    store.setDraft(CID, "Q2");
    expect(store.getSnapshot().sendError[CID]).toBeUndefined();

    store.ask(CID, "Q2");
    await settle();
    calls[1]!.fail(new ChatSendFail(429, "too_many_requests", "slow down"));
    await settle();
    expect(store.getSnapshot().sendError[CID]).toBeDefined();
    store.ask(CID, "Q2");
    expect(store.getSnapshot().sendError[CID]).toBeUndefined();
  });

  it("forgetConversation clears the draft, the send error and the runs", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(endEvent("complete"));
    calls[0]!.finish("ended");
    await settle();
    store.setDraft(CID, "next");
    store.ask(OTHER, "x");
    await settle();
    calls[1]!.fail(new ChatSendFail(429, "too_many_requests", "slow down"));
    await settle();
    store.forgetConversation(CID);
    store.forgetConversation(OTHER);
    expect(store.getSnapshot()).toEqual({ runningById: {}, runningIds: [], runs: {}, drafts: {}, sendError: {}, onScreen: {}, markingRead: {}, referencesOnly: {}, writeMode: {}, condensing: {}, condensingHeard: {} });
  });

  it("a read still pending for a forgotten conversation doesn't put it back in the cache", async () => {
    const { store, calls, fetchOne, queryClient } = setup();
    let resolveRead!: (c: ChatConversationDto) => void;
    fetchOne.mockImplementationOnce(
      () =>
        new Promise<ChatConversationDto>((resolve) => {
          resolveRead = resolve;
        }),
    );
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await settle();
    store.forgetConversation(CID);
    resolveRead(WITH_ANSWER);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(chatKeys.conversation("u1", CID))).toBeUndefined();
    expect(store.getSnapshot().runs[CID]).toBeUndefined();
  });

  it("forgetting the running conversation leaves another conversation's reads going", async () => {
    const { store, calls, fetchOne } = setup();
    store.ask(OTHER, "Elsewhere");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(OTHER);
    await settle();
    expect(fetchOne).toHaveBeenCalledTimes(1);
    fetchOne.mockResolvedValue(WITH_ANSWER);
    store.ask(CID, "Q");
    await settle();
    store.forgetConversation(CID);
    expect(calls[1]!.signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().runs[OTHER]?.[0]?.stored).toEqual(STORED);
  });

  it("forgetting the conversation that is running aborts it", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.forgetConversation(CID);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(store.getSnapshot().runningIds).toEqual([]);
    expect(store.getSnapshot().runs[CID]).toBeUndefined();
  });
});

describe("where a conversation looks", () => {
  interface Save {
    url: string;
    value: boolean;
    succeed(): Promise<void>;
    fail(): Promise<void>;
  }
  let saves: Save[];

  beforeEach(() => {
    saves = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            const { references_only: value } = JSON.parse(String(init!.body)) as { references_only: boolean };
            const answer = async (status: number, body: unknown) => {
              resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
              await settle();
            };
            saves.push({
              url: `${init!.method} ${String(input)}`,
              value,
              succeed: () => answer(200, { id: CID, title: "Q", referencesOnly: value }),
              fail: () => answer(500, { error: { code: "internal", message: "boom" } }),
            });
          }),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const loaded = (referencesOnly: boolean): ChatConversationDto => ({ ...conversation([]), referencesOnly });
  const key = chatKeys.conversation("u1", CID);
  const override = (store: ReturnType<typeof setup>["store"]) => store.getSnapshot().referencesOnly;

  it("the change shows at once and wins until saved; then the loaded conversation has it and is reread", async () => {
    const { store, queryClient, invalidatedKeys } = setup();
    queryClient.setQueryData(key, loaded(false));
    const done = store.setReferencesOnly(CID, true);
    expect(override(store)).toEqual({ [CID]: true });
    await settle();
    expect(saves.map((s) => [s.url, s.value])).toEqual([[`PATCH /api/ai/chat/conversations/${CID}`, true]]);
    queryClient.setQueryData(key, loaded(false));
    expect(override(store)).toEqual({ [CID]: true });
    expect(invalidatedKeys()).toEqual([]);
    await saves[0]!.succeed();
    await done;
    expect(override(store)).toEqual({});
    expect(queryClient.getQueryData<ChatConversationDto>(key)?.referencesOnly).toBe(true);
    expect(invalidatedKeys()).toEqual([key]);
  });

  it("a failed save rejects, drops the change and rereads", async () => {
    const { store, queryClient, invalidatedKeys } = setup();
    queryClient.setQueryData(key, loaded(false));
    const failed = store.setReferencesOnly(CID, true).catch((err: unknown) => err);
    await settle();
    await saves[0]!.fail();
    expect(await failed).toMatchObject({ status: 500 });
    expect(override(store)).toEqual({});
    expect(queryClient.getQueryData<ChatConversationDto>(key)?.referencesOnly).toBe(false);
    expect(invalidatedKeys()).toEqual([key]);
  });

  it("saves of one conversation wait for each other, also after a failure; another conversation doesn't wait", async () => {
    const { store } = setup();
    void store.setReferencesOnly(CID, true).catch(() => undefined);
    void store.setReferencesOnly(CID, false);
    void store.setReferencesOnly(OTHER, true);
    await settle();
    expect(saves.map((s) => s.value)).toEqual([true, true]);
    expect(saves[1]!.url).toContain(OTHER);
    await saves[0]!.fail();
    expect(override(store)[CID]).toBe(false);
    expect(saves).toHaveLength(3);
    expect(saves[2]!.value).toBe(false);
    await saves[2]!.succeed();
    expect(override(store)).toEqual({ [OTHER]: true });
  });

  it("a question carries what the screen shows: the loaded value, or the change being saved", async () => {
    const { store, queryClient, calls } = setup();
    queryClient.setQueryData(key, loaded(true));
    store.ask(CID, "One");
    await settle();
    expect(calls[0]!.referencesOnly).toBe(true);
    store.stop(CID);
    void store.setReferencesOnly(CID, false);
    store.ask(CID, "Two");
    await settle();
    expect(saves).toHaveLength(1);
    expect(calls[1]!.referencesOnly).toBe(false);
  });

  it("after a failed save the question carries the old value again", async () => {
    const { store, queryClient, calls } = setup();
    queryClient.setQueryData(key, loaded(false));
    void store.setReferencesOnly(CID, true).catch(() => undefined);
    await settle();
    await saves[0]!.fail();
    store.ask(CID, "Q");
    await settle();
    expect(calls[0]!.referencesOnly).toBe(false);
  });

  it("a conversation that isn't loaded: the question carries nothing", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    expect(calls[0]!.referencesOnly).toBeUndefined();
  });

  it("every retry sends the value of the moment it was asked, whatever is pressed meanwhile", async () => {
    const { store, queryClient, calls } = setup();
    queryClient.setQueryData(key, loaded(true));
    store.ask(CID, "One");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    store.ask(CID, "Two");
    void store.setReferencesOnly(CID, false);
    await settle();
    await saves[0]!.succeed();
    calls[1]!.fail(busy());
    await vi.advanceTimersByTimeAsync(1000);
    calls[2]!.fail(busy());
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls.map((c) => [c.question, c.referencesOnly])).toEqual([
      ["One", true],
      ["Two", true],
      ["Two", true],
      ["Two", true],
    ]);
  });

  it("the run remembers that there was nothing to read", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    expect(store.getSnapshot().runs[CID]![0]!.withoutReferences).toBeUndefined();
    calls[0]!.emit(tool(0, { kind: "no_references" }));
    calls[0]!.emit(delta(1, "A"));
    expect(store.getSnapshot().runs[CID]![0]!.withoutReferences).toBe(true);
  });

  it("forgetting the conversation drops its change", async () => {
    const { store } = setup();
    void store.setReferencesOnly(CID, true).catch(() => undefined);
    store.forgetConversation(CID);
    expect(override(store)).toEqual({});
  });
});

describe("how a conversation writes notes", () => {
  interface Save {
    body: unknown;
    answer(status: number, body: unknown): Promise<void>;
  }
  let saves: Save[];
  beforeEach(() => {
    saves = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((resolve) => {
            saves.push({
              body: JSON.parse(String(init!.body)),
              answer: async (status, body) => {
                resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
                await settle();
              },
            });
          }),
      ),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const key = chatKeys.conversation("u1", CID);
  const succeed = (save: Save, writeMode: ChatWriteMode) => save.answer(200, { id: CID, title: "Q", referencesOnly: false, writeMode });
  const STATUS: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };

  function loaded(writeMode: ChatWriteMode | undefined, writing = true) {
    const t = setup();
    t.queryClient.setQueryData(key, { ...conversation([]), writeMode });
    t.queryClient.setQueryData(
      chatKeys.status("u1"),
      writing ? { ...STATUS, writing: { mode: "custom", newOwnNote: "auto", newGroupNote: "ask", groupsAutomatic: true } } : STATUS,
    );
    return t;
  }

  it("two quick presses: the last shows at once, is saved after the first, and stays", async () => {
    const { store, queryClient } = loaded("ask");
    void store.setWriteMode(CID, "auto");
    void store.setWriteMode(CID, "custom");
    expect(store.getSnapshot().writeMode).toEqual({ [CID]: "custom" });
    await settle();
    expect(saves.map((s) => s.body)).toEqual([{ write_mode: "auto" }]);
    await succeed(saves[0]!, "auto");
    expect(store.getSnapshot().writeMode).toEqual({ [CID]: "custom" });
    expect(saves.map((s) => s.body)).toEqual([{ write_mode: "auto" }, { write_mode: "custom" }]);
    await succeed(saves[1]!, "custom");
    expect(store.getSnapshot().writeMode).toEqual({});
    expect(queryClient.getQueryData<ChatConversationDto>(key)?.writeMode).toBe("custom");
  });

  it("a failed save rejects and shows the stored mode again", async () => {
    const { store, queryClient } = loaded("ask");
    const failed = store.setWriteMode(CID, "auto").catch((err: unknown) => err);
    await settle();
    await saves[0]!.answer(500, { error: { code: "internal", message: "boom" } });
    expect(await failed).toMatchObject({ status: 500 });
    expect(store.getSnapshot().writeMode).toEqual({});
    expect(queryClient.getQueryData<ChatConversationDto>(key)?.writeMode).toBe("ask");
  });

  it("where it looks and how it writes are saved apart: neither waits for the other or undoes it", async () => {
    const { store } = loaded("ask");
    void store.setReferencesOnly(CID, true);
    void store.setWriteMode(CID, "auto");
    await settle();
    expect(saves.map((s) => s.body)).toEqual([{ references_only: true }, { write_mode: "auto" }]);
    await succeed(saves[1]!, "auto");
    expect(store.getSnapshot()).toMatchObject({ referencesOnly: { [CID]: true }, writeMode: {} });
  });

  it("a question asked right after a press carries the new mode, and the loaded one otherwise", async () => {
    const { store, calls } = loaded("ask");
    store.ask(CID, "One");
    store.stop(CID);
    void store.setWriteMode(CID, "auto");
    store.ask(CID, "Two");
    await settle();
    expect(calls.map((c) => [c.question, c.writeMode])).toEqual([
      ["One", "ask"],
      ["Two", "auto"],
    ]);
  });

  it("no mode is sent to a server whose status doesn't have writing", async () => {
    const { store, calls } = loaded("auto", false);
    store.ask(CID, "Q", "auto");
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.writeMode).toBeUndefined();
  });

  it("forgetting the conversation drops its change", () => {
    const { store } = loaded("ask");
    void store.setWriteMode(CID, "auto").catch(() => undefined);
    store.forgetConversation(CID);
    expect(store.getSnapshot().writeMode).toEqual({});
  });
});

describe("a note from an answer", () => {
  const DRAFT: ChatNoteDto = { id: "d1", state: "draft", title: "Plan", markdown: "Text", group: null, leftOut: 0, sources: [], unavailableSources: 0 };
  const key = chatKeys.conversation("u1", CID);
  const withNote = (note: ChatNoteDto) => conversation([message(UMID, "user", "Q"), { ...message(AMID, "assistant", ""), note }]);
  const CREATING = withNote({ ...DRAFT, creating: true });
  const CREATED = withNote({ ...DRAFT, state: "created" });

  let visibility: DocumentVisibilityState;
  beforeEach(() => {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "visibilityState");
  });
  function setVisibility(next: DocumentVisibilityState): void {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  /** On screen, and the creating copy arrives after that, as it does when a conversation is opened. */
  function creating() {
    const t = setup();
    t.fetchOne.mockImplementation(async () => structuredClone(CREATING));
    const leave = t.store.showOnScreen(CID);
    t.queryClient.setQueryData(key, CREATING);
    const shown = () => t.queryClient.getQueryData<ChatConversationDto>(key)?.messages[1]?.note;
    return { ...t, leave, shown };
  }

  it("the run has the end's note before the conversation is read again, and the title of the note being created", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit({ type: "activity", data: { state: "preparing", title: "Plan" } });
    expect(store.getSnapshot().runningById[CID]?.activity).toMatchObject({ state: "preparing", title: "Plan" });
    calls[0]!.emit({ type: "end", data: { status: "complete", messageId: AMID, note: DRAFT } });
    expect(store.getSnapshot().runs[CID]?.[0]?.note).toEqual(DRAFT);
  });

  it.each([
    ["a created note makes the notes list be read again, also with no view of the conversation open", { ...DRAFT, state: "created" as const }, true],
    ["a draft leaves the notes list alone", DRAFT, false],
  ])("%s", async (_name, note, reread) => {
    const { store, calls, queryClient } = setup();
    queryClient.setQueryData(["notes"], []);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    expect(queryClient.getQueryState(["notes"])?.isInvalidated).toBe(false);
    calls[0]!.emit({ type: "end", data: { status: "complete", messageId: AMID, note } });
    expect(queryClient.getQueryState(["notes"])?.isInvalidated).toBe(reread);
  });

  it("while it is being created the conversation is read every second, until the mark is gone", async () => {
    const { fetchOne, shown } = creating();
    await settle();
    expect(fetchOne).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(2);
    expect(shown()?.creating).toBe(true);
    fetchOne.mockImplementation(async () => CREATED);
    await vi.advanceTimersByTimeAsync(1000);
    expect(shown()).toEqual({ ...DRAFT, state: "created" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchOne).toHaveBeenCalledTimes(3);
  });

  it("after 30 reads, failed ones counted, it goes on every 5 seconds, and the card is free once the mark is gone", async () => {
    const { fetchOne, shown } = creating();
    fetchOne.mockImplementationOnce(() => Promise.reject(new ApiFail(500, "internal", "boom")));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchOne).toHaveBeenCalledTimes(30);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchOne).toHaveBeenCalledTimes(30);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchOne).toHaveBeenCalledTimes(31);
    fetchOne.mockImplementation(async () => withNote(DRAFT));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shown()).toEqual(DRAFT);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchOne).toHaveBeenCalledTimes(32);
  });

  it("no read while the tab is hidden, also not one under way; shown again it reads at once and goes on", async () => {
    const { fetchOne, shown } = creating();
    fetchOne.mockImplementationOnce((_id, signal) => new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(signal!.reason))));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    setVisibility("hidden");
    expect(fetchOne.mock.calls[0]![1]!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    setVisibility("visible");
    await settle();
    expect(fetchOne).toHaveBeenCalledTimes(2);
    fetchOne.mockImplementation(async () => CREATED);
    await vi.advanceTimersByTimeAsync(1000);
    expect(shown()?.state).toBe("created");
  });

  it("no read after leaving the conversation; coming back reads at once", async () => {
    const { store, fetchOne, leave } = creating();
    leave();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchOne).not.toHaveBeenCalled();
    store.showOnScreen(CID);
    await settle();
    expect(fetchOne).toHaveBeenCalledTimes(1);
  });

  it("a 404 ends the reads", async () => {
    const { fetchOne, invalidatedKeys } = creating();
    fetchOne.mockImplementation(() => Promise.reject(new ApiFail(404, "not_found", "gone")));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    expect(invalidatedKeys()).toContainEqual(key);
  });

  it("a copy asked for before the conversation changed here is dropped, and the next read brings a newer one", async () => {
    const { queryClient, fetchOne } = creating();
    let arrive!: (c: ChatConversationDto) => void;
    fetchOne.mockImplementationOnce(() => new Promise((resolve) => (arrive = resolve)));
    await vi.advanceTimersByTimeAsync(1000);
    queryClient.setQueryData<ChatConversationDto>(key, (old) => ({ ...old!, title: "Renamed" }));
    arrive(structuredClone(CREATING));
    await settle();
    expect(queryClient.getQueryData<ChatConversationDto>(key)?.title).toBe("Renamed");
    fetchOne.mockImplementation(async () => ({ ...CREATED, title: "Renamed" }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(queryClient.getQueryData<ChatConversationDto>(key)).toEqual({ ...CREATED, title: "Renamed" });
  });

  it("after a Stop, a stored answer whose note is being created is read again until it is done", async () => {
    const { store, calls, fetchOne, queryClient } = setup();
    store.showOnScreen(CID);
    fetchOne.mockResolvedValueOnce(CREATING).mockResolvedValue(CREATED);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await settle();
    expect(queryClient.getQueryData(key)).toEqual(CREATING);
    await vi.advanceTimersByTimeAsync(1000);
    expect(queryClient.getQueryData(key)).toEqual(CREATED);
  });

  it("signing out ends the reads", async () => {
    const { store, fetchOne } = creating();
    store.abortRunning();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchOne).not.toHaveBeenCalled();
  });
});

describe("abortRunning", () => {
  it("aborts the question in flight, and the store still takes the next question", async () => {
    const { store, calls, fetchOne } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.abortRunning();
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(store.getSnapshot().runningIds).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchOne).not.toHaveBeenCalled();

    store.ask(CID, "Again");
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.signal.aborted).toBe(false);
    expect(store.getSnapshot().runningById[CID]?.question).toBe("Again");
  });

  it("stops the reads after a stop: no read fires once the clock moves on", async () => {
    const { store, calls, fetchOne } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await settle();
    expect(fetchOne).toHaveBeenCalledTimes(1);
    store.abortRunning();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fetchOne).toHaveBeenCalledTimes(1);
    expect(fetchOne.mock.calls[0]![1]?.aborted).toBe(true);
  });

  it("stops the chat_busy resends", async () => {
    const { store, calls } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    await settle();
    store.ask(CID, "Again");
    await settle();
    calls[1]!.fail(busy());
    await settle();
    store.abortRunning();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().runningIds).toEqual([]);
  });
});

describe("getChatStore", () => {
  it("creates the store once and hangs it and its abort on the holder", () => {
    const holder = createChatHolder("u1");
    const queryClient = new QueryClient();
    const store = getChatStore(holder, queryClient);
    expect(getChatStore(holder, queryClient)).toBe(store);
    expect(holder.store).toBe(store);
    const abort = vi.spyOn(store, "abortRunning");
    holder.abortRunning?.();
    expect(abort).toHaveBeenCalledTimes(1);
  });

  it("separate holders get separate stores", () => {
    const queryClient = new QueryClient();
    expect(getChatStore(createChatHolder("u1"), queryClient)).not.toBe(getChatStore(createChatHolder("u1"), queryClient));
  });

  it("refuses a holder with no user and hangs nothing on it", () => {
    const holder = createChatHolder(null);
    expect(() => getChatStore(holder, new QueryClient())).toThrow();
    expect(holder.store).toBeNull();
    expect(holder.abortRunning).toBeNull();
  });
});

describe("marking read", () => {
  const LISTS = chatKeys.conversations("u1");
  const NOTE_LIST = chatKeys.noteConversations("u1", "n1");
  const summary = (id: string, unread: boolean) => ({ id, title: "Q", updatedAt: "2026-01-01T00:00:00.000Z", unread });

  let visibility: DocumentVisibilityState;
  let reads: Array<{ conversationId: string; messageId: string }>;
  let answerRead: () => Response | Promise<Response>;

  beforeEach(() => {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
    reads = [];
    answerRead = () => new Response(null, { status: 204 });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const match = /^\/api\/ai\/chat\/conversations\/([^/]+)\/read$/.exec(String(input));
        if (match === null || init?.method !== "POST") return new Response("{}", { status: 404 });
        reads.push({ conversationId: match[1]!, messageId: (JSON.parse(String(init.body)) as { message_id: string }).message_id });
        return answerRead();
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "visibilityState");
  });

  function setVisibility(next: DocumentVisibilityState): void {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) await settle();
  }

  async function endOnce(t: ReturnType<typeof setup>, event: ChatStreamEvent): Promise<void> {
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.calls[0]!.emit(delta(1, "Part"));
    t.calls[0]!.emit(event);
    t.calls[0]!.finish("ended");
    await flush();
  }

  it("a conversation is on screen while a view shows it and the tab is visible; releasing twice counts once", () => {
    const { store } = setup();
    visibility = "hidden";
    const releasePage = store.showOnScreen(CID);
    expect(store.getSnapshot().onScreen).toEqual({});
    setVisibility("visible");
    expect(store.getSnapshot().onScreen).toEqual({ [CID]: true });
    const releasePanel = store.showOnScreen(CID);
    releasePage();
    releasePage();
    expect(store.getSnapshot().onScreen).toEqual({ [CID]: true });
    setVisibility("hidden");
    expect(store.getSnapshot().onScreen).toEqual({});
    setVisibility("visible");
    releasePanel();
    expect(store.getSnapshot().onScreen).toEqual({});
    const before = store.getSnapshot();
    setVisibility("hidden");
    setVisibility("visible");
    expect(store.getSnapshot()).toBe(before);
  });

  it("an answer that ends while its conversation is on screen is marked read with the end's message id, once", async () => {
    const t = setup();
    t.store.showOnScreen(CID);
    await endOnce(t, endEvent("complete"));
    expect(reads).toEqual([{ conversationId: CID, messageId: AMID }]);
    t.store.markRead(CID, AMID);
    await flush();
    expect(reads).toHaveLength(1);
  });

  it("failed and stopped answers that end on screen are marked read too, once each", async () => {
    for (const event of [endEvent("error", "upstream_error"), endEvent("stopped", "step_limit")]) {
      reads = [];
      const t = setup();
      t.fetchOne.mockResolvedValue(WITH_ANSWER);
      t.store.showOnScreen(CID);
      await endOnce(t, event);
      expect(reads).toEqual([{ conversationId: CID, messageId: AMID }]);
    }
  });

  it("an answer that ends while its conversation isn't on screen sends nothing from the store", async () => {
    const cases: Array<(t: ReturnType<typeof setup>) => void> = [
      () => undefined,
      (t) => void t.store.showOnScreen(OTHER),
      (t) => {
        visibility = "hidden";
        t.store.showOnScreen(CID);
      },
      (t) => t.store.showOnScreen(CID)(),
    ];
    for (const arrange of cases) {
      visibility = "visible";
      const t = setup();
      t.fetchOne.mockResolvedValue(WITH_ANSWER);
      arrange(t);
      await endOnce(t, endEvent("stopped", "step_limit"));
      expect(t.store.getSnapshot().runs[CID]?.[0]?.stored).toEqual(STORED);
    }
    expect(reads).toEqual([]);
  });

  it("an answer that couldn't be saved sends nothing", async () => {
    const t = setup();
    t.store.showOnScreen(CID);
    await endOnce(t, endEvent("error", "save_failed", null));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toEqual([]);
  });

  it("after a Stop on screen the read goes with the stored answer's id once a reread finds it, even with the view gone", async () => {
    const t = setup();
    t.fetchOne.mockResolvedValueOnce(WITHOUT_ANSWER).mockResolvedValue(WITH_ANSWER);
    const release = t.store.showOnScreen(CID);
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.store.stop(CID);
    release();
    await flush();
    expect(reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(reads).toEqual([{ conversationId: CID, messageId: AMID }]);
  });

  it("a Stop whose reread never finds the answer sends nothing", async () => {
    const t = setup();
    t.store.showOnScreen(CID);
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.store.stop(CID);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.fetchOne).toHaveBeenCalledTimes(5);
    expect(reads).toEqual([]);
  });

  it("a stream that closes without an end while the tab is hidden sends nothing", async () => {
    const t = setup();
    t.fetchOne.mockResolvedValue(WITH_ANSWER);
    t.store.showOnScreen(CID);
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    setVisibility("hidden");
    t.calls[0]!.finish("closed");
    await flush();
    expect(t.store.getSnapshot().runs[CID]?.[0]?.stored).toEqual(STORED);
    expect(reads).toEqual([]);
  });

  it("sending patches the lists to read before the request settles, cancels a list fetch in flight, and invalidates the lists after", async () => {
    const { store, queryClient } = setup();
    let releaseRead: () => void = () => undefined;
    answerRead = () => new Promise<Response>((resolve) => (releaseRead = () => resolve(new Response(null, { status: 204 }))));
    queryClient.setQueryData(NOTE_LIST, [summary(CID, true)]);
    queryClient.setQueryData(LISTS, [summary(CID, true), summary(OTHER, true)]);
    let landList: (v: unknown) => void = () => undefined;
    queryClient
      .fetchQuery({ queryKey: LISTS, queryFn: () => new Promise((resolve) => (landList = resolve)), staleTime: 0 })
      .catch(() => undefined);
    await settle();
    expect(queryClient.getQueryState(LISTS)?.fetchStatus).toBe("fetching");

    store.markRead(CID, AMID);
    expect(store.getSnapshot().markingRead).toEqual({ [CID]: true });
    await flush();
    landList([summary(CID, true), summary(OTHER, true)]);
    await flush();
    expect(reads).toEqual([{ conversationId: CID, messageId: AMID }]);
    expect(queryClient.getQueryData(NOTE_LIST)).toEqual([summary(CID, false)]);
    expect(queryClient.getQueryData(LISTS)).toEqual([summary(CID, false), summary(OTHER, true)]);

    releaseRead();
    await flush();
    expect(store.getSnapshot().markingRead).toEqual({});
    expect(queryClient.getQueryState(NOTE_LIST)?.isInvalidated).toBe(true);
  });

  it("a failed request still invalidates the lists, so they show the server's mark again", async () => {
    const { store, queryClient } = setup();
    answerRead = () => new Response(JSON.stringify({ error: { code: "internal", message: "x" } }), { status: 500 });
    queryClient.setQueryData(LISTS, [summary(CID, true), summary(OTHER, true)]);
    store.markRead(CID, AMID);
    await flush();
    expect(queryClient.getQueryData(LISTS)).toEqual([summary(CID, false), summary(OTHER, true)]);
    expect(queryClient.getQueryState(LISTS)?.isInvalidated).toBe(true);
    expect(store.getSnapshot().markingRead).toEqual({});
  });

  it("a list's first load under way isn't cancelled: it lands while the request is in flight", async () => {
    const { store, queryClient } = setup();
    let releaseRead: () => void = () => undefined;
    answerRead = () => new Promise<Response>((resolve) => (releaseRead = () => resolve(new Response(null, { status: 204 }))));
    let landList: (v: unknown) => void = () => undefined;
    queryClient.fetchQuery({ queryKey: LISTS, queryFn: () => new Promise((resolve) => (landList = resolve)) }).catch(() => undefined);
    await settle();
    store.markRead(CID, AMID);
    await flush();
    landList([summary(CID, true), summary(OTHER, true)]);
    await flush();
    expect(queryClient.getQueryData(LISTS)).toEqual([summary(CID, true), summary(OTHER, true)]);
    expect(showsUnread(store.getSnapshot(), CID, true)).toBe(false);
    releaseRead();
    await flush();
  });

  it("only lists that show the conversation unread are written, so another list stays invalidated", async () => {
    const { store, queryClient } = setup();
    let releaseRead: () => void = () => undefined;
    answerRead = () => new Promise<Response>((resolve) => (releaseRead = () => resolve(new Response(null, { status: 204 }))));
    queryClient.setQueryData(LISTS, [summary(OTHER, true)]);
    queryClient.setQueryData(NOTE_LIST, [summary(CID, false)]);
    await queryClient.invalidateQueries({ queryKey: LISTS });
    store.markRead(CID, AMID);
    await flush();
    expect(queryClient.getQueryState(LISTS)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(NOTE_LIST)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryData(LISTS)).toEqual([summary(OTHER, true)]);
    releaseRead();
    await flush();
  });

  describe("a Stop before the first event", () => {
    const SHOWN = conversation([message("u0", "user", "Earlier"), message("a0", "assistant", "Earlier answer")]);

    function stopEarly(o: { onScreen: boolean }) {
      const t = setup();
      t.queryClient.setQueryData(chatKeys.conversation("u1", CID), SHOWN);
      t.fetchOne.mockResolvedValueOnce(SHOWN).mockResolvedValue(WITH_ANSWER);
      if (o.onScreen) t.store.showOnScreen(CID);
      t.store.ask(CID, "Q");
      t.store.stop(CID);
      return t;
    }

    it("on screen, the stopped answer the server stored anyway is marked read once a reread finds it", async () => {
      stopEarly({ onScreen: true });
      await flush();
      expect(reads).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      await flush();
      expect(reads).toEqual([{ conversationId: CID, messageId: AMID }]);
    });

    it("on screen, the content is reread again once that answer is there, since the reread at the stop can have come too early", async () => {
      const t = stopEarly({ onScreen: true });
      const rereads = () => t.invalidatedKeys().filter((key) => JSON.stringify(key) === JSON.stringify(chatKeys.conversation("u1", CID))).length;
      await flush();
      expect(rereads()).toBe(1);
      await vi.advanceTimersByTimeAsync(1000);
      await flush();
      expect(rereads()).toBe(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rereads()).toBe(2);
    });

    it("off screen, nothing is sent", async () => {
      const t = stopEarly({ onScreen: false });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.fetchOne).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
    });

    it("a question asked next in that conversation stops the looking", async () => {
      const t = stopEarly({ onScreen: true });
      await flush();
      t.store.ask(CID, "Again");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(t.fetchOne).toHaveBeenCalledTimes(1);
      expect(reads).toEqual([]);
    });
  });

  it("the row isn't drawn unread while a read request is in flight, whatever a list fetch says meanwhile", async () => {
    const { store } = setup();
    let releaseHeld: () => void = () => undefined;
    answerRead = () => new Promise<Response>((resolve) => (releaseHeld = () => resolve(new Response(null, { status: 204 }))));
    expect(showsUnread(store.getSnapshot(), CID, true)).toBe(true);
    store.markRead(CID, AMID);
    await flush();
    expect(showsUnread(store.getSnapshot(), CID, true)).toBe(false);
    expect(showsUnread(store.getSnapshot(), OTHER, true)).toBe(true);
    releaseHeld();
    await flush();
    expect(showsUnread(store.getSnapshot(), CID, true)).toBe(true);
    const release = store.showOnScreen(CID);
    expect(showsUnread(store.getSnapshot(), CID, true)).toBe(false);
    release();
    expect(showsUnread(store.getSnapshot(), CID, false)).toBe(false);
  });

  it("one request per conversation and message; a failed one goes again once the conversation is back on screen, a 404 never", async () => {
    const { store } = setup();
    store.markRead(CID, AMID);
    store.markRead(CID, AMID);
    store.markRead(CID, UMID);
    store.markRead(OTHER, AMID);
    await flush();
    expect(reads).toEqual([
      { conversationId: CID, messageId: AMID },
      { conversationId: CID, messageId: UMID },
      { conversationId: OTHER, messageId: AMID },
    ]);

    reads = [];
    answerRead = () => new Response(JSON.stringify({ error: { code: "internal", message: "x" } }), { status: 500 });
    store.markRead(CID, "a-failed");
    await flush();
    store.markRead(CID, "a-failed");
    await flush();
    expect(reads).toHaveLength(1);
    store.showOnScreen(CID)();
    store.markRead(CID, "a-failed");
    await flush();
    expect(reads).toHaveLength(2);

    reads = [];
    answerRead = () => new Response(JSON.stringify({ error: { code: "not_found", message: "x" } }), { status: 404 });
    store.markRead(OTHER, "a-gone");
    await flush();
    store.showOnScreen(OTHER)();
    store.markRead(OTHER, "a-gone");
    await flush();
    expect(reads).toHaveLength(1);
  });
});

describe("suggested changes to notes", () => {
  const NOTE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const OLD: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
  const EDITS = [{ automatic: false, leftOut: 0, places: [{ id: "s1", state: "pending" as const, blockId: "b1", canRevert: false }] }];

  async function asked(status: ChatStatusDto | undefined, noteId?: string) {
    const t = setup();
    if (status !== undefined) t.queryClient.setQueryData(chatKeys.status("u1"), status);
    t.store.ask(CID, "Q", undefined, noteId);
    await settle();
    return t;
  }

  it.each([
    ["the status says the server takes them", { ...OLD, edits: true } as ChatStatusDto, true, NOTE],
    ["the server is older", OLD, undefined, undefined],
    ["the status isn't loaded", undefined, undefined, undefined],
  ])("the question carries the new keys only when %s", async (_name, status, edits, noteId) => {
    const { calls } = await asked(status, NOTE);
    expect([calls[0]!.edits, calls[0]!.noteId]).toEqual([edits, noteId]);
  });

  it("a question asked away from a note names none", async () => {
    const { calls } = await asked({ ...OLD, edits: true });
    expect([calls[0]!.edits, calls[0]!.noteId]).toEqual([true, undefined]);
  });

  it("an end with changes keeps them on the run and has the notes' suggestions read again", async () => {
    const { store, calls, invalidatedKeys } = await asked({ ...OLD, edits: true }, NOTE);
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit({ type: "end", data: { status: "complete", messageId: AMID, edits: EDITS } });
    expect(store.getSnapshot().runs[CID]![0]!.edits).toEqual(EDITS);
    expect(invalidatedKeys()).toContainEqual(["edit-suggestions"]);
    expect(invalidatedKeys()).toContainEqual(["note-edits"]);
  });

  it("an end without changes reads no suggestions", async () => {
    const { calls, invalidatedKeys } = await asked({ ...OLD, edits: true }, NOTE);
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(endEvent("complete"));
    expect(invalidatedKeys()).not.toContainEqual(["edit-suggestions"]);
  });

  it("a stopped answer that turns out to hold changes has the suggestions read again", async () => {
    const t = setup();
    t.fetchOne.mockResolvedValue(conversation([message(UMID, "user", "Q"), { ...STORED, edits: EDITS }]));
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.store.stop(CID);
    await settle();
    expect(t.invalidatedKeys()).toContainEqual(["edit-suggestions"]);
  });

  it("stopped while changes are being applied: the conversation is read until none is, then the suggestions once more", async () => {
    const t = setup();
    const key = chatKeys.conversation("u1", CID);
    const answer = (edits: ChatMessageDto["edits"]) => conversation([message(UMID, "user", "Q"), { ...STORED, edits }]);
    const rereads = () => t.invalidatedKeys().filter((k) => k?.[0] === "edit-suggestions").length;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    t.store.showOnScreen(CID);
    t.fetchOne.mockResolvedValueOnce(answer([{ ...EDITS[0]!, applying: true }])).mockResolvedValue(answer(EDITS));
    t.store.ask(CID, "Q");
    await settle();
    t.calls[0]!.emit(conversationEvent());
    t.store.stop(CID);
    await settle();
    expect(rereads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.queryClient.getQueryData<ChatConversationDto>(key)?.messages[1]?.edits).toEqual(EDITS);
    expect(rereads()).toBe(2);
    vi.unstubAllGlobals();
  });
});

describe("condensing by hand", () => {
  const KEY = chatKeys.conversation("u1", CID);
  const USAGE: ChatUsageDto = { unit: "char", limit: 71_000, total: 20_000, parts: { fixed: 15_000, memory: 4_000, question: 100, read: 900 }, reported: false, condense: "done" };
  const SUMMARY: ChatSummaryDto = { throughMessageId: "a0", text: "Short", skipped: 0, sources: [], fileNames: [] };
  const refusal = (status: number, code: string) => new ChatSendFail(status, code, code);

  function started() {
    const s = setup();
    s.queryClient.setQueryData(KEY, WITHOUT_ANSWER);
    s.store.condense(CID);
    const state = () => s.store.getSnapshot().condensing[CID];
    const cached = () => s.queryClient.getQueryData<ChatConversationDto>(KEY)!;
    return { ...s, state, cached };
  }

  it("is working until it ends, then writes the usage and summary at once and rereads", async () => {
    const { store, condenses, state, cached, invalidatedKeys } = started();
    const t0 = performance.now();
    expect(state()).toBe("working");
    await vi.advanceTimersByTimeAsync(3_000);
    condenses[0]!.activity();
    expect(store.getSnapshot().condensingHeard[CID]).toEqual({ startedAt: t0, at: t0 + 3_000 });
    condenses[0]!.finish({ ok: true, usage: USAGE, summary: SUMMARY });
    await settle();
    expect(state()).toBeUndefined();
    expect(store.getSnapshot().condensingHeard).toEqual({});
    expect(cached()).toMatchObject({ usage: USAGE, summary: SUMMARY });
    expect(invalidatedKeys()).toContainEqual(KEY);
  });

  it.each([
    ["a reported failure", (c: CondenseCall) => c.finish({ ok: false }), false],
    ["a stream closed without end", (c: CondenseCall) => c.finish("closed"), true],
    ["a lost connection", (c: CondenseCall) => c.fail(new TypeError("network")), true],
    ["a server error", (c: CondenseCall) => c.fail(refusal(500, "internal")), false],
  ])("fails on %s and can be tried again", async (_name, end, rereads) => {
    const { store, condenses, state, cached, invalidatedKeys } = started();
    end(condenses[0]!);
    await settle();
    expect(state()).toBe("failed");
    expect(store.getSnapshot().condensingHeard).toEqual({});
    expect(cached()).toBe(WITHOUT_ANSWER);
    expect(invalidatedKeys().length > 0).toBe(rereads);
    store.condense(CID);
    expect(state()).toBe("working");
    condenses[1]!.finish({ ok: true, usage: USAGE, summary: SUMMARY });
    await settle();
    expect(state()).toBeUndefined();
  });

  it.each([
    ["a stream closed without end", (c: CondenseCall) => c.finish("closed")],
    ["a lost connection", (c: CondenseCall) => c.fail(new TypeError("network"))],
  ])("asks again while the server still holds the conversation after %s", async (_name, end) => {
    const { store, calls, condenses } = started();
    end(condenses[0]!);
    await settle();
    store.ask(CID, "Q");
    calls[0]!.fail(busy());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toHaveLength(2);
    expect(store.getSnapshot().sendError).toEqual({});
  });

  it("counts as condensed when the connection was cut after part of it was saved", async () => {
    const { condenses, state, cached, fetchOne } = started();
    fetchOne.mockResolvedValue({ ...WITHOUT_ANSWER, usage: USAGE, summary: SUMMARY });
    condenses[0]!.finish("closed");
    await settle();
    expect(state()).toBeUndefined();
    expect(cached()).toMatchObject({ usage: USAGE, summary: SUMMARY });
  });

  it("forgets a failure when a question is asked", async () => {
    const { store, condenses, state } = started();
    condenses[0]!.finish({ ok: false });
    await settle();
    store.ask(CID, "Q");
    expect(state()).toBeUndefined();
  });

  it("sends no question while working and keeps the draft", () => {
    const { store, stream, state } = started();
    store.setDraft(CID, "Q");
    store.ask(CID, "Q");
    expect(stream).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toMatchObject({ drafts: { [CID]: "Q" }, runningIds: [] });
    expect(state()).toBe("working");
    store.ask(OTHER, "Q");
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("starts once per conversation, and not while one of its questions is running", () => {
    const { store, condenses } = started();
    store.condense(CID);
    expect(condenses).toHaveLength(1);
    store.ask(OTHER, "Q");
    store.condense(OTHER);
    expect(condenses).toHaveLength(1);
    expect(store.getSnapshot().sendError[OTHER]).toEqual({ code: "chat_busy" });
  });

  it.each([
    [409, "chat_busy"],
    [429, "too_many_requests"],
    [503, "ai_chat_unavailable"],
    [503, "provider_unavailable"],
  ])("says why where a refused question would: %i %s", async (status, code) => {
    const { store, condenses, state } = started();
    condenses[0]!.fail(refusal(status, code));
    await settle();
    expect(state()).toBeUndefined();
    expect(store.getSnapshot().sendError[CID]).toEqual({ code });
  });

  it.each([
    [409, "nothing_to_condense"],
    [404, "not_found"],
  ])("rereads the conversation, saying nothing, on %i %s", async (status, code) => {
    const { store, condenses, state, invalidatedKeys } = started();
    condenses[0]!.fail(refusal(status, code));
    await settle();
    expect(state()).toBeUndefined();
    expect(store.getSnapshot().sendError).toEqual({});
    expect(invalidatedKeys()).toContainEqual(KEY);
  });

  it("tries again while the server still holds the slot of a stopped question", async () => {
    const { store, calls, condenses } = setup();
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    store.stop(CID);
    store.condense(CID);
    condenses[0]!.fail(busy());
    await vi.advanceTimersByTimeAsync(1_000);
    expect(condenses).toHaveLength(2);
    expect(store.getSnapshot().condensing[CID]).toBe("working");
  });

  it.each(["abortRunning", "forgetConversation"] as const)("%s aborts it and leaves nothing behind", async (how) => {
    const { store, condenses, state, cached } = started();
    if (how === "abortRunning") store.abortRunning();
    else store.forgetConversation(CID);
    expect(condenses[0]!.signal.aborted).toBe(true);
    condenses[0]!.activity();
    condenses[0]!.finish({ ok: true, usage: USAGE, summary: SUMMARY });
    await settle();
    expect(state()).toBeUndefined();
    expect(store.getSnapshot().condensingHeard).toEqual({});
    expect(cached()).toBe(WITHOUT_ANSWER);
  });

  it("writes the usage from an answer's end into the conversation before rereading it", async () => {
    const { store, queryClient, calls } = setup();
    queryClient.setQueryData(KEY, WITHOUT_ANSWER);
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit({ type: "end", data: { messageId: AMID, status: "complete", usage: USAGE } });
    expect(queryClient.getQueryData<ChatConversationDto>(KEY)!.usage).toEqual(USAGE);
    expect(queryClient.getQueryState(KEY)!.isInvalidated).toBe(true);
  });

  it("keeps the earlier usage when an end has none", async () => {
    const { store, queryClient, calls } = setup();
    queryClient.setQueryData(KEY, { ...WITHOUT_ANSWER, usage: USAGE });
    store.ask(CID, "Q");
    await settle();
    calls[0]!.emit(conversationEvent());
    calls[0]!.emit(endEvent("complete"));
    expect(queryClient.getQueryData<ChatConversationDto>(KEY)!.usage).toEqual(USAGE);
  });
});

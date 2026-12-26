import type { QueryClient } from "@tanstack/react-query";
import type { ChatConversationDto, ChatEndCode, ChatMessageDto, ChatMessageStatus, ChatStatusDto, ChatToolDisplay } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import type { ChatHolder } from "@/lib/chat-holder";
import { ChatSendFail, fetchConversation, streamChatQuestion, type ChatStreamEvent } from "./chat-api";

export interface ChatRunStep {
  step: number;
  text: string;
  tools: ChatToolDisplay[];
}

export interface ChatRunEnd {
  status: ChatMessageStatus;
  code?: ChatEndCode;
  messageId: string | null;
}

export interface ChatRun {
  conversationId: string;
  question: string;
  userMessageId: string | null;
  steps: ChatRunStep[];
  phase: "sending" | "streaming" | "done";
  /** From the `end` event, or { status: "stopped", code: "aborted" } set locally on Stop or on a stream closed without `end`. */
  end: ChatRunEnd | null;
  /** The stored assistant message that replaced the streamed one (refetch after a non-complete end or a stop). */
  stored: ChatMessageDto | null;
}

export interface ChatSendError {
  code: string;
  reason?: ChatStatusDto["reason"];
}

export interface ChatStoreSnapshot {
  running: ChatRun | null;
  /** Runs this tab has seen, per conversation, oldest first; matched to stored messages by `userMessageId`. */
  runs: Readonly<Record<string, readonly ChatRun[]>>;
  drafts: Readonly<Record<string, string>>;
  sendError: Readonly<Record<string, ChatSendError>>;
}

export interface ChatStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ChatStoreSnapshot;
  setDraft(conversationId: string, text: string): void;
  ask(conversationId: string, question: string): void;
  stop(): void;
  forgetConversation(conversationId: string): void;
  abortRunning(): void;
}

// The server keeps the person busy after a stop until the read in flight comes back and the answer is saved, so the stored
// message (and a free slot for the next question) can lag the stop by a few seconds.
const STOP_REFETCH_ATTEMPTS = 5;
const BUSY_SEND_ATTEMPTS = 5;
const RETRY_INTERVAL_MS = 1000;

const STOPPED: ChatRunEnd = { status: "stopped", code: "aborted", messageId: null };

function without<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function storedAnswer(conversation: ChatConversationDto, userMessageId: string): ChatMessageDto | null {
  const i = conversation.messages.findIndex((m) => m.id === userMessageId);
  const next = i >= 0 ? conversation.messages[i + 1] : undefined;
  return next?.role === "assistant" ? next : null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A run is replaced, never mutated, so the snapshot changes identity; `ref.run` follows the latest copy. */
interface RunRef {
  run: ChatRun;
}

export function createChatStore(o: {
  userId: string;
  queryClient: QueryClient;
  stream?: typeof streamChatQuestion;
  fetchConversation?: typeof fetchConversation;
  sleep?: (ms: number) => Promise<void>;
}): ChatStore {
  const { userId, queryClient } = o;
  const stream = o.stream ?? streamChatQuestion;
  const fetchOne = o.fetchConversation ?? fetchConversation;
  const sleep = o.sleep ?? defaultSleep;

  let snapshot: ChatStoreSnapshot = { running: null, runs: {}, drafts: {}, sendError: {} };
  const listeners = new Set<() => void>();
  const live = new Map<AbortController, string>();
  let current: { ref: RunRef; controller: AbortController } | null = null;
  let lastStopped: string | null = null;

  function commit(next: ChatStoreSnapshot): void {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  }

  function invalidate(queryKey: readonly unknown[]): void {
    void queryClient.invalidateQueries({ queryKey });
  }

  function update(ref: RunRef, patch: Partial<ChatRun>): void {
    const old = ref.run;
    const next: ChatRun = { ...old, ...patch };
    ref.run = next;
    const list = snapshot.runs[old.conversationId];
    const i = list ? list.indexOf(old) : -1;
    const runs = list && i >= 0 ? { ...snapshot.runs, [old.conversationId]: list.map((r, k) => (k === i ? next : r)) } : snapshot.runs;
    const running = snapshot.running === old ? (next.phase === "done" ? null : next) : snapshot.running;
    commit({ ...snapshot, runs, running });
  }

  function patchStep(ref: RunRef, step: number, change: (s: ChatRunStep) => ChatRunStep): void {
    const steps = ref.run.steps;
    const i = steps.findIndex((s) => s.step === step);
    const next = i >= 0 ? steps.map((s, k) => (k === i ? change(s) : s)) : [...steps, change({ step, text: "", tools: [] })];
    update(ref, { steps: next });
  }

  /** Resolves early, without error, when the signal aborts; callers check `signal.aborted` after. */
  function wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done);
      sleep(ms).then(done, done);
    });
  }

  async function refetchStored(ref: RunRef, attempts: number): Promise<void> {
    const { conversationId, userMessageId } = ref.run;
    if (userMessageId === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    live.set(controller, conversationId);
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) {
          await wait(RETRY_INTERVAL_MS, signal);
          if (signal.aborted) return;
        }
        let conversation: ChatConversationDto;
        try {
          conversation = await fetchOne(conversationId, signal);
        } catch {
          if (signal.aborted) return;
          continue;
        }
        if (signal.aborted) return;
        const stored = storedAnswer(conversation, userMessageId);
        if (stored) {
          queryClient.setQueryData(chatKeys.conversation(userId, conversationId), conversation);
          update(ref, { stored });
          return;
        }
      }
    } finally {
      live.delete(controller);
    }
  }

  function finishStopped(ref: RunRef, refetch: boolean): void {
    lastStopped = ref.run.conversationId;
    update(ref, { end: STOPPED, phase: "done" });
    if (refetch) void refetchStored(ref, STOP_REFETCH_ATTEMPTS);
  }

  /** Stopped before the server took the question: it may or may not have stored it, so the content is reread instead of keeping a run that would show it twice. */
  function withdraw(ref: RunRef): void {
    const { conversationId } = ref.run;
    lastStopped = conversationId;
    const rest = (snapshot.runs[conversationId] ?? []).filter((r) => r !== ref.run);
    commit({
      ...snapshot,
      running: snapshot.running === ref.run ? null : snapshot.running,
      runs: rest.length > 0 ? { ...snapshot.runs, [conversationId]: rest } : without(snapshot.runs, conversationId),
    });
    invalidate(chatKeys.conversation(userId, conversationId));
  }

  function clearDraft(conversationId: string): void {
    if (conversationId in snapshot.drafts) commit({ ...snapshot, drafts: without(snapshot.drafts, conversationId) });
  }

  function onEvent(ref: RunRef, event: ChatStreamEvent): void {
    switch (event.type) {
      case "conversation":
        update(ref, { userMessageId: event.data.userMessageId });
        invalidate(chatKeys.conversations(userId));
        return;
      case "delta": {
        const { text } = event.data;
        patchStep(ref, event.data.step, (s) => ({ ...s, text: s.text + text }));
        return;
      }
      case "tool": {
        const { display } = event.data;
        patchStep(ref, event.data.step, (s) => ({ ...s, tools: [...s.tools, display] }));
        return;
      }
      case "end": {
        const { status, code, messageId } = event.data;
        const end: ChatRunEnd = code === undefined ? { status, messageId } : { status, code, messageId };
        lastStopped = null;
        update(ref, { end, phase: "done" });
        const { conversationId } = ref.run;
        invalidate(chatKeys.conversations(userId));
        if (status === "complete") invalidate(chatKeys.conversation(userId, conversationId));
        // On save_failed nothing was stored; the streamed text on screen is all there is.
        else if (code !== "save_failed") void refetchStored(ref, 1);
        return;
      }
      default:
        return;
    }
  }

  function refuse(ref: RunRef, err: unknown): void {
    const { conversationId } = ref.run;
    const error: ChatSendError = { code: err instanceof ApiFail ? err.code : "internal" };
    if (err instanceof ChatSendFail && err.reason !== undefined) error.reason = err.reason;
    const status = err instanceof ApiFail ? err.status : 0;
    // A refused question was never stored, so its run is dropped rather than shown as an unanswered question.
    const list = snapshot.runs[conversationId] ?? [];
    const rest = list.filter((r) => r !== ref.run);
    const runs = rest.length > 0 ? { ...snapshot.runs, [conversationId]: rest } : without(snapshot.runs, conversationId);
    const drafts = status === 404 ? without(snapshot.drafts, conversationId) : snapshot.drafts;
    commit({
      ...snapshot,
      running: snapshot.running === ref.run ? null : snapshot.running,
      runs,
      drafts,
      sendError: { ...snapshot.sendError, [conversationId]: error },
    });
    if (status === 404) {
      invalidate(chatKeys.conversation(userId, conversationId));
      invalidate(chatKeys.status(userId));
    } else if (status === 503 && error.code === "ai_chat_unavailable") {
      invalidate(chatKeys.status(userId));
    }
  }

  async function execute(ref: RunRef): Promise<void> {
    const { conversationId, question } = ref.run;
    const controller = new AbortController();
    const { signal } = controller;
    live.set(controller, conversationId);
    current = { ref, controller };
    let accepted = false;
    const accept = () => {
      if (accepted) return;
      accepted = true;
      lastStopped = null;
      clearDraft(conversationId);
      update(ref, { phase: "streaming" });
    };
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await stream({
            conversationId,
            question,
            signal,
            // Frames already read can still arrive after a stop; they belong to a run that is over.
            onEvent: (event) => {
              if (signal.aborted || ref.run.phase === "done") return;
              accept();
              onEvent(ref, event);
            },
          });
          // Stop and abortRunning finish the run themselves.
          if (signal.aborted) return;
          if (!accepted) {
            // This route writes `conversation` before anything else, so a stream with no event never answered this question.
            refuse(ref, new Error("stream closed before any event"));
            invalidate(chatKeys.conversation(userId, conversationId));
            return;
          }
          if (ref.run.phase !== "done") finishStopped(ref, true);
          return;
        } catch (err) {
          if (signal.aborted) return;
          if (accepted) {
            if (ref.run.phase !== "done") finishStopped(ref, true);
            return;
          }
          const busy = err instanceof ApiFail && err.status === 409 && err.code === "chat_busy";
          if (busy && lastStopped === conversationId && attempt < BUSY_SEND_ATTEMPTS) {
            await wait(RETRY_INTERVAL_MS, signal);
            if (signal.aborted) return;
            continue;
          }
          refuse(ref, err);
          return;
        }
      }
    } finally {
      live.delete(controller);
      if (current?.controller === controller) current = null;
    }
  }

  function abortRunning(): void {
    const running = current;
    for (const controller of [...live.keys()]) controller.abort();
    live.clear();
    current = null;
    if (running && running.ref.run.phase !== "done") finishStopped(running.ref, false);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    setDraft(conversationId, text) {
      if (snapshot.drafts[conversationId] === text && !(conversationId in snapshot.sendError)) return;
      commit({ ...snapshot, drafts: { ...snapshot.drafts, [conversationId]: text }, sendError: without(snapshot.sendError, conversationId) });
    },
    ask(conversationId, question) {
      if (snapshot.running !== null) {
        commit({ ...snapshot, sendError: { ...snapshot.sendError, [conversationId]: { code: "chat_busy" } } });
        return;
      }
      const run: ChatRun = { conversationId, question, userMessageId: null, steps: [], phase: "sending", end: null, stored: null };
      commit({
        ...snapshot,
        running: run,
        runs: { ...snapshot.runs, [conversationId]: [...(snapshot.runs[conversationId] ?? []), run] },
        sendError: without(snapshot.sendError, conversationId),
      });
      void execute({ run });
    },
    stop() {
      const running = current;
      if (!running || running.ref.run.phase === "done") return;
      running.controller.abort();
      if (running.ref.run.phase === "sending") withdraw(running.ref);
      else finishStopped(running.ref, true);
    },
    forgetConversation(conversationId) {
      for (const [controller, id] of [...live]) {
        if (id !== conversationId) continue;
        controller.abort();
        live.delete(controller);
      }
      const running = current;
      if (running && running.ref.run.conversationId === conversationId) {
        current = null;
        if (running.ref.run.phase !== "done") update(running.ref, { end: STOPPED, phase: "done" });
      }
      if (lastStopped === conversationId) lastStopped = null;
      commit({
        ...snapshot,
        runs: without(snapshot.runs, conversationId),
        drafts: without(snapshot.drafts, conversationId),
        sendError: without(snapshot.sendError, conversationId),
      });
    },
    abortRunning,
  };
}

/** Creates the store on first use and sets holder.store and holder.abortRunning; later calls return the same instance. */
export function getChatStore(holder: ChatHolder, queryClient: QueryClient): ChatStore {
  if (holder.store !== null) return holder.store as ChatStore;
  // The provider-less default holder is shared by every tree without a session; a store on it would leak between them.
  if (holder.userId === null) throw new Error("Chat store needs a holder for a signed-in user");
  const store = createChatStore({ userId: holder.userId, queryClient });
  holder.store = store;
  holder.abortRunning = () => store.abortRunning();
  return store;
}

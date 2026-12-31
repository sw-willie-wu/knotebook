import { hashKey, type QueryClient } from "@tanstack/react-query";
import type {
  ChatActivityState,
  ChatConversationDto,
  ChatConversationSummaryDto,
  ChatEndCode,
  ChatMessageDto,
  ChatMessageStatus,
  ChatNoteDto,
  ChatNoteEditsDto,
  ChatRecordStepDto,
  ChatStatusDto,
  ChatWriteMode,
  SearchGroupKind,
} from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { NOTE_EDITS_QUERY_KEY } from "@/api/noteEdits";
import { editKeys } from "@/components/ai-edits/edits-api";
import type { ChatHolder } from "@/lib/chat-holder";
import {
  ChatSendFail,
  fetchConversation,
  markConversationRead,
  streamChatCondense,
  streamChatQuestion,
  updateConversation,
  type ChatAnswering,
  type ChatCondenseResult,
  type ChatStreamEvent,
} from "./chat-api";

export type ChatRunStep = ChatRecordStepDto;

export interface ChatRunEnd {
  status: ChatMessageStatus;
  code?: ChatEndCode;
  messageId: string | null;
}

/** `at` is when it was last heard of, on the `performance.now()` clock. */
export interface ChatRunActivity {
  state: ChatActivityState | "writing";
  at: number;
  /** The note being created; only with `preparing`. */
  title?: string;
}

export interface ChatRun {
  conversationId: string;
  question: string;
  /** What the screen showed when it was asked, sent with every attempt; undefined when the conversation wasn't loaded. */
  referencesOnly?: boolean;
  /** Undefined when the server can't write notes from chat. */
  writeMode?: ChatWriteMode;
  /** The server takes suggested changes; kept from when it was asked, like the note below. */
  suggestsEdits?: true;
  /** The note it was asked beside, sent only with `suggestsEdits`. */
  noteId?: string;
  /** The server found no reference to read for this question. */
  withoutReferences?: true;
  userMessageId: string | null;
  steps: ChatRunStep[];
  phase: "sending" | "streaming" | "done";
  /** On the `performance.now()` clock. */
  startedAt: number;
  /** Null until the server has sent its first request to the model. */
  activity: ChatRunActivity | null;
  /** The server sends activity events, so their absence means something. */
  reportsActivity?: true;
  /** From the `end` event, or { status: "stopped", code: "aborted" } set locally on Stop or on a stream closed without `end`. */
  end: ChatRunEnd | null;
  /** The stored assistant message that replaced the streamed one (refetch after a non-complete end or a stop). */
  stored: ChatMessageDto | null;
  /** From the `end` event: the note this answer made or proposed, shown before the conversation is read again. */
  note?: ChatNoteDto;
  /** From the `end` event: the changes to notes this answer made or suggested. */
  edits?: ChatNoteEditsDto[];
  /** From the `end` event: what the searches for this answer never got through. */
  searchCut?: SearchGroupKind[];
  /** It ended while its conversation was on screen. */
  endedOnScreen?: true;
}

export interface ChatSendError {
  code: string;
  reason?: ChatStatusDto["reason"];
  answering?: readonly ChatAnswering[];
}

export interface ChatStoreSnapshot {
  runningById: Readonly<Record<string, ChatRun>>;
  /** In the order asked; a new array only when a conversation starts or stops running, so its readers don't re-render per streamed piece. */
  runningIds: readonly string[];
  /** Runs this tab has seen, per conversation, oldest first; matched to stored messages by `userMessageId`. */
  runs: Readonly<Record<string, readonly ChatRun[]>>;
  drafts: Readonly<Record<string, string>>;
  sendError: Readonly<Record<string, ChatSendError>>;
  /** Conversations shown by a mounted conversation view while the browser tab is visible. */
  onScreen: Readonly<Record<string, true>>;
  /** Conversations with a read request in flight. */
  markingRead: Readonly<Record<string, true>>;
  /** Where the conversation looks while a change is being saved; wins over the loaded conversation. */
  referencesOnly: Readonly<Record<string, boolean>>;
  /** Like `referencesOnly`, for how the conversation writes notes. */
  writeMode: Readonly<Record<string, ChatWriteMode>>;
  /** Condensing by hand: under way, or the last try didn't work. */
  condensing: Readonly<Record<string, "working" | "failed">>;
  /** Only while "working": when it started and when the server was last heard from, on the `performance.now()` clock. */
  condensingHeard: Readonly<Record<string, { startedAt: number; at: number }>>;
}

/** What is saved per conversation from its question box. */
type SavedSetting = "referencesOnly" | "writeMode";

export interface ChatStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ChatStoreSnapshot;
  setDraft(conversationId: string, text: string): void;
  /** `writeMode` is for a conversation that was just created and isn't loaded yet; `noteId` is the note beside the question box. */
  ask(conversationId: string, question: string, writeMode?: ChatWriteMode, noteId?: string): void;
  stop(conversationId: string): void;
  /** Condenses the earlier conversation; no question in it is sent meanwhile. */
  condense(conversationId: string): void;
  forgetConversation(conversationId: string): void;
  abortRunning(): void;
  /** Counts one mounted view of the conversation until the returned function is called. */
  showOnScreen(conversationId: string): () => void;
  /** Marks the conversation read through `messageId`; sends at most once per conversation and message. */
  markRead(conversationId: string, messageId: string): void;
  /** Shows at once; rejects when it couldn't be saved. */
  setReferencesOnly(conversationId: string, value: boolean): Promise<void>;
  /** Shows at once; rejects when it couldn't be saved. */
  setWriteMode(conversationId: string, value: ChatWriteMode): Promise<void>;
}

/** How the conversation writes notes as the screen shows it; undefined until it is loaded. */
export function shownWriteMode(snapshot: ChatStoreSnapshot, conversationId: string, loaded: ChatConversationDto | undefined): ChatWriteMode | undefined {
  return snapshot.writeMode[conversationId] ?? (loaded === undefined ? undefined : (loaded.writeMode ?? "ask"));
}

/** Whether a list row draws the server's unread mark: never while the conversation is on screen or being marked read. */
export function showsUnread(snapshot: ChatStoreSnapshot, conversationId: string, unread: boolean): boolean {
  return unread && !(conversationId in snapshot.onScreen) && !(conversationId in snapshot.markingRead);
}

// The server keeps a stopped conversation busy, and counts it against the person's limit, until the read in flight comes back
// and the answer is saved, so the stored message (and a free slot for the next question) can lag the stop by a few seconds.
const STOP_REFETCH_ATTEMPTS = 5;
const BUSY_SEND_ATTEMPTS = 5;
const RETRY_INTERVAL_MS = 1000;
const WRITING_QUICK_READS = 30;
const WRITING_SLOW_INTERVAL_MS = 5000;
// A stopped question normally frees its slot within a second or two; a refusal at the limit later than this is taken as real.
const LIMIT_RETRY_AFTER_STOP_MS = 10_000;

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

/** The server is creating a note or changing notes that this conversation shows. */
function hasWritesUnderWay(conversation: ChatConversationDto | undefined): boolean {
  return conversation?.messages.some((m) => m.note?.creating === true || m.edits?.some((e) => e.applying === true)) ?? false;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tabVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function sameKeys(a: Readonly<Record<string, true>>, b: Readonly<Record<string, true>>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b);
}

/** A run is replaced, never mutated, so the snapshot changes identity; `ref.run` follows the latest copy. */
interface RunRef {
  run: ChatRun;
  /** Set when the run ends: an answer that ends on screen is read even if the view is gone by the time it is stored. */
  endedOnScreen?: boolean;
}

/** "failed" is sent again once the conversation comes back on screen; the others never are. */
type ReadState = "sending" | "done" | "failed";

export function createChatStore(o: {
  userId: string;
  queryClient: QueryClient;
  stream?: typeof streamChatQuestion;
  condense?: typeof streamChatCondense;
  fetchConversation?: typeof fetchConversation;
  sleep?: (ms: number) => Promise<void>;
}): ChatStore {
  const { userId, queryClient } = o;
  const stream = o.stream ?? streamChatQuestion;
  const condenseStream = o.condense ?? streamChatCondense;
  const fetchOne = o.fetchConversation ?? fetchConversation;
  const sleep = o.sleep ?? defaultSleep;

  let snapshot: ChatStoreSnapshot = { runningById: {}, runningIds: [], runs: {}, drafts: {}, sendError: {}, onScreen: {}, markingRead: {}, referencesOnly: {}, writeMode: {}, condensing: {}, condensingHeard: {} };
  const listeners = new Set<() => void>();
  const live = new Map<AbortController, string>();
  const current = new Map<string, { ref: RunRef; controller: AbortController }>();
  /** When each conversation was stopped, until a question in it is accepted. */
  const stoppedAt = new Map<string, number>();
  const views = new Map<string, number>();
  const reads = new Map<string, Map<string, ReadState>>();
  const marking = new Map<string, number>();
  const withdrawn = new Map<string, AbortController>();
  /** The last save asked for in each conversation, until it ends. */
  const saves: Record<SavedSetting, Map<string, Promise<void>>> = { referencesOnly: new Map(), writeMode: new Map() };
  /** Conversations on screen with a write under way, each with what stops its reads. */
  const writingReads = new Map<string, AbortController>();

  function commit(next: ChatStoreSnapshot): void {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  }

  function invalidate(queryKey: readonly unknown[]): void {
    void queryClient.invalidateQueries({ queryKey });
  }

  function runningWithout(run: ChatRun): Pick<ChatStoreSnapshot, "runningById" | "runningIds"> {
    const { runningById, runningIds } = snapshot;
    if (runningById[run.conversationId] !== run) return { runningById, runningIds };
    return { runningById: without(runningById, run.conversationId), runningIds: runningIds.filter((id) => id !== run.conversationId) };
  }

  function stoppedRecently(): boolean {
    const now = Date.now();
    for (const at of stoppedAt.values()) if (now - at < LIMIT_RETRY_AFTER_STOP_MS) return true;
    return false;
  }

  function isOnScreen(conversationId: string): boolean {
    return conversationId in snapshot.onScreen;
  }

  function refreshOnScreen(): void {
    const next: Record<string, true> = {};
    if (tabVisible()) for (const id of views.keys()) next[id] = true;
    const before = snapshot.onScreen;
    if (sameKeys(before, next)) return;
    for (const id of Object.keys(next)) {
      if (id in before) continue;
      const sent = reads.get(id);
      if (sent) for (const [messageId, state] of [...sent]) if (state === "failed") sent.delete(messageId);
    }
    commit({ ...snapshot, onScreen: next });
    for (const id of Object.keys(before)) if (!(id in next)) stopWritingReads(id);
    for (const id of Object.keys(next)) if (!(id in before)) readWhileWriting(id, true);
  }

  function conversationKey(conversationId: string) {
    return chatKeys.conversation(userId, conversationId);
  }

  function cachedConversation(conversationId: string): ChatConversationDto | undefined {
    return queryClient.getQueryData<ChatConversationDto>(conversationKey(conversationId));
  }

  function stopWritingReads(conversationId: string): void {
    writingReads.get(conversationId)?.abort();
    writingReads.delete(conversationId);
  }

  /** Starts, keeps or stops the reads for what the cache holds now. After a 404 the entry stays, so nothing starts again until the conversation leaves the screen. */
  function readWhileWriting(conversationId: string, atOnce = false): void {
    if (!hasWritesUnderWay(cachedConversation(conversationId))) {
      // A note's own list leaves suggestions out while they are being applied, so the ones left over show only once it is read again.
      if (writingReads.has(conversationId)) rereadSuggestions();
      stopWritingReads(conversationId);
      return;
    }
    if (writingReads.has(conversationId) || !isOnScreen(conversationId)) return;
    const controller = new AbortController();
    writingReads.set(conversationId, controller);
    void rereadWriting(conversationId, controller, atOnce);
  }

  async function rereadWriting(conversationId: string, controller: AbortController, atOnce: boolean): Promise<void> {
    const { signal } = controller;
    live.set(controller, conversationId);
    try {
      for (let tries = 0; ; tries++) {
        if (tries > 0 || !atOnce) await wait(tries < WRITING_QUICK_READS ? RETRY_INTERVAL_MS : WRITING_SLOW_INTERVAL_MS, signal);
        if (signal.aborted) return;
        const before = cachedConversation(conversationId);
        try {
          const conversation = await fetchOne(conversationId, signal);
          // Changed meanwhile, for example by a rename: this copy may be the older one, and the next read brings a newer one.
          if (!signal.aborted && cachedConversation(conversationId) === before) queryClient.setQueryData(conversationKey(conversationId), conversation);
        } catch (err) {
          if (!signal.aborted && err instanceof ApiFail && err.status === 404) {
            invalidate(conversationKey(conversationId));
            return;
          }
        }
      }
    } finally {
      live.delete(controller);
    }
  }

  let stopWatchingCache: (() => void) | null = null;
  function watchCache(on: boolean): void {
    if (on === (stopWatchingCache !== null)) return;
    if (!on) {
      stopWatchingCache?.();
      stopWatchingCache = null;
      return;
    }
    stopWatchingCache = queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "updated" && type !== "removed") return;
      for (const id of Object.keys(snapshot.onScreen)) if (query.queryHash === hashKey(conversationKey(id))) readWhileWriting(id);
    });
  }

  let watchingVisibility = false;
  function watchVisibility(on: boolean): void {
    if (typeof document === "undefined" || on === watchingVisibility) return;
    watchingVisibility = on;
    if (on) document.addEventListener("visibilitychange", refreshOnScreen);
    else document.removeEventListener("visibilitychange", refreshOnScreen);
  }

  function setMarking(conversationId: string, delta: 1 | -1): void {
    const n = (marking.get(conversationId) ?? 0) + delta;
    if (n > 0) marking.set(conversationId, n);
    else marking.delete(conversationId);
    const has = conversationId in snapshot.markingRead;
    if (n > 0 && !has) commit({ ...snapshot, markingRead: { ...snapshot.markingRead, [conversationId]: true } });
    else if (n <= 0 && has) commit({ ...snapshot, markingRead: without(snapshot.markingRead, conversationId) });
  }

  /** Only lists that show this conversation unread are written: writing a list also clears its invalidated flag. */
  function patchListsRead(conversationId: string): void {
    for (const query of queryClient.getQueryCache().findAll({ queryKey: chatKeys.conversations(userId) })) {
      const list = query.state.data as ChatConversationSummaryDto[] | undefined;
      if (!list?.some((c) => c.id === conversationId && c.unread)) continue;
      queryClient.setQueryData<ChatConversationSummaryDto[]>(
        query.queryKey,
        list.map((c) => (c.id === conversationId ? { ...c, unread: false } : c)),
      );
    }
  }

  function markRead(conversationId: string, messageId: string): void {
    let sent = reads.get(conversationId);
    if (sent?.has(messageId)) return;
    if (!sent) {
      sent = new Map();
      reads.set(conversationId, sent);
    }
    const entry = sent;
    entry.set(messageId, "sending");
    setMarking(conversationId, 1);
    const lists = chatKeys.conversations(userId);
    const request = markConversationRead(conversationId, messageId);
    // A list fetch already under way could land after the patch and bring the old mark back.
    const patched = queryClient
      .cancelQueries({ queryKey: lists, predicate: (q) => q.state.data !== undefined })
      .then(() => patchListsRead(conversationId));
    void Promise.allSettled([request, patched]).then(([result]) => {
      if (result.status === "fulfilled") entry.set(messageId, "done");
      // A 404 means the conversation is gone; there is nothing left to mark.
      else entry.set(messageId, result.reason instanceof ApiFail && result.reason.status === 404 ? "done" : "failed");
      setMarking(conversationId, -1);
      invalidate(lists);
    });
  }

  function saveSetting<K extends SavedSetting>(conversationId: string, setting: K, value: NonNullable<ChatConversationDto[K]>): Promise<void> {
    const key = conversationKey(conversationId);
    const pending = saves[setting];
    const show = (values: ChatStoreSnapshot[SavedSetting]) => commit({ ...snapshot, [setting]: values });
    show({ ...snapshot[setting], [conversationId]: value } as ChatStoreSnapshot[K]);
    const before = pending.get(conversationId) ?? Promise.resolve();
    const settle = () => {
      if (pending.get(conversationId) === save) {
        pending.delete(conversationId);
        show(without<boolean | ChatWriteMode>(snapshot[setting], conversationId) as ChatStoreSnapshot[K]);
      }
      // Also drops a read that began before the save and would bring the old value back.
      invalidate(key);
    };
    // One after another, or two quick presses could reach the server in the wrong order.
    const save: Promise<void> = before
      .catch(() => undefined)
      .then(() => updateConversation(conversationId, { [setting]: value }))
      .then(
        (saved) => {
          queryClient.setQueryData<ChatConversationDto>(key, (old) => (old === undefined ? old : { ...old, [setting]: saved[setting] ?? value }));
          settle();
        },
        (err: unknown) => {
          settle();
          throw err;
        },
      );
    pending.set(conversationId, save);
    return save;
  }

  function shownReferencesOnly(conversationId: string): boolean | undefined {
    return snapshot.referencesOnly[conversationId] ?? cachedConversation(conversationId)?.referencesOnly;
  }

  function canWriteNotes(): boolean {
    return queryClient.getQueryData<ChatStatusDto>(chatKeys.status(userId))?.writing !== undefined;
  }

  function takesEdits(): boolean {
    return queryClient.getQueryData<ChatStatusDto>(chatKeys.status(userId))?.edits === true;
  }

  /** An answer with changes has stored suggestions for open notes to show, and may have written some notes itself. */
  function rereadSuggestions(): void {
    invalidate(editKeys.all);
    invalidate(NOTE_EDITS_QUERY_KEY("").slice(0, -1));
  }

  function patchConversation(conversationId: string, patch: Partial<ChatConversationDto>): void {
    queryClient.setQueryData<ChatConversationDto>(conversationKey(conversationId), (old) => (old === undefined ? old : { ...old, ...patch }));
  }

  function update(ref: RunRef, patch: Partial<ChatRun>): void {
    const old = ref.run;
    const next: ChatRun = { ...old, ...patch };
    ref.run = next;
    const list = snapshot.runs[old.conversationId];
    const i = list ? list.indexOf(old) : -1;
    const runs = list && i >= 0 ? { ...snapshot.runs, [old.conversationId]: list.map((r, k) => (k === i ? next : r)) } : snapshot.runs;
    const running =
      snapshot.runningById[old.conversationId] !== old
        ? {}
        : next.phase === "done"
          ? runningWithout(old)
          : { runningById: { ...snapshot.runningById, [old.conversationId]: next } };
    commit({ ...snapshot, runs, ...running });
  }

  function patchStep(ref: RunRef, step: number, change: (s: ChatRunStep) => ChatRunStep, more: Partial<ChatRun> = {}): void {
    const steps = ref.run.steps;
    const i = steps.findIndex((s) => s.step === step);
    const next = i >= 0 ? steps.map((s, k) => (k === i ? change(s) : s)) : [...steps, change({ step, text: "", tools: [] })];
    update(ref, { ...more, steps: next });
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

  /** Null when aborted or when no read finds the message. */
  async function rereadUntil(
    conversationId: string,
    attempts: number,
    find: (conversation: ChatConversationDto) => ChatMessageDto | null,
    controller = new AbortController(),
  ): Promise<{ conversation: ChatConversationDto; found: ChatMessageDto } | null> {
    const { signal } = controller;
    live.set(controller, conversationId);
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) {
          await wait(RETRY_INTERVAL_MS, signal);
          if (signal.aborted) return null;
        }
        let conversation: ChatConversationDto;
        try {
          conversation = await fetchOne(conversationId, signal);
        } catch {
          if (signal.aborted) return null;
          continue;
        }
        if (signal.aborted) return null;
        const found = find(conversation);
        if (found) return { conversation, found };
      }
      return null;
    } finally {
      live.delete(controller);
    }
  }

  async function refetchStored(ref: RunRef, attempts: number): Promise<void> {
    const { conversationId, userMessageId } = ref.run;
    if (userMessageId === null) return;
    const result = await rereadUntil(conversationId, attempts, (conversation) => storedAnswer(conversation, userMessageId));
    if (result === null) return;
    queryClient.setQueryData(chatKeys.conversation(userId, conversationId), result.conversation);
    update(ref, { stored: result.found });
    if (result.found.edits !== undefined) rereadSuggestions();
    if (ref.endedOnScreen) markRead(conversationId, result.found.id);
  }

  /**
   * A question stopped before its first event may still be taken by the server, which then stores it and a stopped answer after the
   * content was reread at the stop. The question is the first one not in the copy shown at the stop.
   */
  function showWithdrawnAnswer(conversationId: string, shownIds: ReadonlySet<string>): void {
    const controller = new AbortController();
    withdrawn.get(conversationId)?.abort();
    withdrawn.set(conversationId, controller);
    const find = (conversation: ChatConversationDto) => {
      const i = conversation.messages.findIndex((m) => m.role === "user" && !shownIds.has(m.id));
      const answer = i >= 0 ? conversation.messages[i + 1] : undefined;
      return answer?.role === "assistant" ? answer : null;
    };
    void rereadUntil(conversationId, STOP_REFETCH_ATTEMPTS, find, controller).then((result) => {
      if (withdrawn.get(conversationId) === controller) withdrawn.delete(conversationId);
      if (result === null) return;
      // Not written into the cache from here: the reread at the stop may still be on its way and would put the older content back.
      invalidate(conversationKey(conversationId));
      markRead(conversationId, result.found.id);
    });
  }

  function finishStopped(ref: RunRef, refetch: boolean): void {
    stoppedAt.set(ref.run.conversationId, Date.now());
    ref.endedOnScreen = isOnScreen(ref.run.conversationId);
    update(ref, { end: STOPPED, phase: "done" });
    if (refetch) void refetchStored(ref, STOP_REFETCH_ATTEMPTS);
  }

  /** Stopped before the server took the question: it may or may not have stored it, so the content is reread instead of keeping a run that would show it twice. */
  function withdraw(ref: RunRef): void {
    const { conversationId } = ref.run;
    stoppedAt.set(conversationId, Date.now());
    const rest = (snapshot.runs[conversationId] ?? []).filter((r) => r !== ref.run);
    commit({
      ...snapshot,
      ...runningWithout(ref.run),
      runs: rest.length > 0 ? { ...snapshot.runs, [conversationId]: rest } : without(snapshot.runs, conversationId),
    });
    const shown = queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation(userId, conversationId));
    invalidate(chatKeys.conversation(userId, conversationId));
    if (shown !== undefined && isOnScreen(conversationId)) showWithdrawnAnswer(conversationId, new Set(shown.messages.map((m) => m.id)));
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
        patchStep(ref, event.data.step, (s) => ({ ...s, text: s.text + text }), { activity: { state: "writing", at: performance.now() } });
        return;
      }
      case "activity":
        update(ref, { activity: { ...event.data, at: performance.now() }, reportsActivity: true });
        return;
      case "tool": {
        const { display } = event.data;
        if (display.kind === "no_references") update(ref, { withoutReferences: true });
        patchStep(ref, event.data.step, (s) => ({ ...s, tools: [...s.tools, display] }));
        return;
      }
      case "end": {
        const { status, code, messageId, note, edits, usage, searchCut } = event.data;
        const end: ChatRunEnd = code === undefined ? { status, messageId } : { status, code, messageId };
        const { conversationId } = ref.run;
        ref.endedOnScreen = isOnScreen(conversationId);
        update(ref, { end, phase: "done", note, edits, searchCut, ...(ref.endedOnScreen ? { endedOnScreen: true } : {}) });
        invalidate(chatKeys.conversations(userId));
        if (note?.state === "created") invalidate(["notes"]);
        if (edits !== undefined) rereadSuggestions();
        if (usage !== undefined) patchConversation(conversationId, { usage });
        // After the list invalidation, so the read request's cancel stops the fetch it started.
        if (ref.endedOnScreen && messageId !== null) markRead(conversationId, messageId);
        if (status === "complete") invalidate(chatKeys.conversation(userId, conversationId));
        // On save_failed nothing was stored; the streamed text on screen is all there is.
        else if (code !== "save_failed") void refetchStored(ref, 1);
        return;
      }
      default:
        return;
    }
  }

  function sendErrorOf(err: unknown): ChatSendError {
    const error: ChatSendError = { code: err instanceof ApiFail ? err.code : "internal" };
    if (err instanceof ChatSendFail && err.reason !== undefined) error.reason = err.reason;
    if (err instanceof ChatSendFail && err.answering !== undefined) error.answering = err.answering;
    return error;
  }

  /** Right after a stop the server may still hold the slot, so these refusals are worth another try. */
  function refusedByStop(conversationId: string, err: unknown): boolean {
    const refused = err instanceof ApiFail && err.status === 409 ? err.code : null;
    return (refused === "chat_busy" && stoppedAt.has(conversationId)) || (refused === "chat_answering_limit" && stoppedRecently());
  }

  function refuse(ref: RunRef, err: unknown): void {
    const { conversationId } = ref.run;
    const error = sendErrorOf(err);
    const status = err instanceof ApiFail ? err.status : 0;
    // A refused question was never stored, so its run is dropped rather than shown as an unanswered question.
    const list = snapshot.runs[conversationId] ?? [];
    const rest = list.filter((r) => r !== ref.run);
    const runs = rest.length > 0 ? { ...snapshot.runs, [conversationId]: rest } : without(snapshot.runs, conversationId);
    const drafts = status === 404 ? without(snapshot.drafts, conversationId) : snapshot.drafts;
    commit({
      ...snapshot,
      ...runningWithout(ref.run),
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
    const { conversationId, question, referencesOnly, writeMode, suggestsEdits, noteId } = ref.run;
    const controller = new AbortController();
    const { signal } = controller;
    live.set(controller, conversationId);
    current.set(conversationId, { ref, controller });
    let accepted = false;
    const accept = () => {
      if (accepted) return;
      accepted = true;
      stoppedAt.delete(conversationId);
      clearDraft(conversationId);
      update(ref, { phase: "streaming" });
    };
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await stream({
            conversationId,
            question,
            referencesOnly,
            writeMode,
            edits: suggestsEdits,
            noteId,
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
          if (refusedByStop(conversationId, err) && attempt < BUSY_SEND_ATTEMPTS) {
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
      if (current.get(conversationId)?.controller === controller) current.delete(conversationId);
    }
  }

  function withoutCondensing(conversationId: string): Pick<ChatStoreSnapshot, "condensing" | "condensingHeard"> {
    return { condensing: without(snapshot.condensing, conversationId), condensingHeard: without(snapshot.condensingHeard, conversationId) };
  }

  function condenseFailed(conversationId: string): void {
    commit({ ...snapshot, ...withoutCondensing(conversationId), condensing: { ...snapshot.condensing, [conversationId]: "failed" } });
  }

  function refuseCondense(conversationId: string, err: ApiFail): void {
    const { code, status } = err;
    // What is on screen is out of date: the conversation is gone, or another tab has condensed it.
    if (status === 404 || code === "nothing_to_condense") {
      commit({ ...snapshot, ...withoutCondensing(conversationId) });
      invalidate(conversationKey(conversationId));
      if (status === 404) invalidate(chatKeys.status(userId));
      return;
    }
    // These say why, where a refused question would.
    if (code === "chat_busy" || code === "chat_answering_limit" || code === "too_many_requests" || code === "provider_unavailable" || code === "ai_chat_unavailable") {
      commit({ ...snapshot, ...withoutCondensing(conversationId), sendError: { ...snapshot.sendError, [conversationId]: sendErrorOf(err) } });
      if (code === "ai_chat_unavailable") invalidate(chatKeys.status(userId));
      return;
    }
    condenseFailed(conversationId);
  }

  /** The server may have saved part of it, and may still hold the conversation. */
  async function condenseCutOff(conversationId: string, signal: AbortSignal): Promise<void> {
    const before = cachedConversation(conversationId)?.summary?.throughMessageId;
    const stored = await fetchOne(conversationId, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (stored?.summary !== undefined && stored.summary.throughMessageId !== before) {
      finishCondense(conversationId, { ok: true, usage: stored.usage, summary: stored.summary });
    } else {
      condenseFailed(conversationId);
      invalidate(conversationKey(conversationId));
    }
    stoppedAt.set(conversationId, Date.now());
  }

  function finishCondense(conversationId: string, result: ChatCondenseResult): void {
    if (!result.ok) {
      condenseFailed(conversationId);
      return;
    }
    stoppedAt.delete(conversationId);
    const { usage, summary } = result;
    // Before the state goes, so no frame shows the old usage with nothing under way.
    patchConversation(conversationId, { ...(usage === undefined ? {} : { usage }), ...(summary === undefined ? {} : { summary }) });
    commit({ ...snapshot, ...withoutCondensing(conversationId) });
    // Also drops a read that began earlier, and takes away the line about messages left out.
    invalidate(conversationKey(conversationId));
  }

  async function executeCondense(conversationId: string): Promise<void> {
    const controller = new AbortController();
    const { signal } = controller;
    live.set(controller, conversationId);
    const heard = () => {
      // Frames already read can still arrive after an abort.
      const before = snapshot.condensingHeard[conversationId];
      if (signal.aborted || before === undefined) return;
      stoppedAt.delete(conversationId);
      commit({ ...snapshot, condensingHeard: { ...snapshot.condensingHeard, [conversationId]: { ...before, at: performance.now() } } });
    };
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await condenseStream({ conversationId, signal, onActivity: heard });
          if (signal.aborted) return;
          if (result === "closed") await condenseCutOff(conversationId, signal);
          else finishCondense(conversationId, result);
          return;
        } catch (err) {
          if (signal.aborted) return;
          if (refusedByStop(conversationId, err) && attempt < BUSY_SEND_ATTEMPTS) {
            await wait(RETRY_INTERVAL_MS, signal);
            if (signal.aborted) return;
            continue;
          }
          if (err instanceof ApiFail) refuseCondense(conversationId, err);
          else await condenseCutOff(conversationId, signal);
          return;
        }
      }
    } finally {
      live.delete(controller);
    }
  }

  function abortRunning(): void {
    const running = [...current.values()];
    for (const controller of [...live.keys()]) controller.abort();
    live.clear();
    current.clear();
    for (const { ref } of running) if (ref.run.phase !== "done") finishStopped(ref, false);
    for (const [id, state] of Object.entries(snapshot.condensing)) if (state === "working") commit({ ...snapshot, ...withoutCondensing(id) });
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
    ask(conversationId, question, writeMode, noteId) {
      // The draft stays for when it is done.
      if (snapshot.condensing[conversationId] === "working") return;
      if (conversationId in snapshot.runningById) {
        commit({ ...snapshot, sendError: { ...snapshot.sendError, [conversationId]: { code: "chat_busy" } } });
        return;
      }
      // Asking clears the mark on the server, and the next question's answer must not be taken for the withdrawn one's.
      withdrawn.get(conversationId)?.abort();
      withdrawn.delete(conversationId);
      const referencesOnly = shownReferencesOnly(conversationId);
      const suggests = takesEdits() ? { suggestsEdits: true as const, noteId } : {};
      const run: ChatRun = {
        ...suggests,
        conversationId,
        question,
        referencesOnly,
        writeMode: canWriteNotes() ? (writeMode ?? shownWriteMode(snapshot, conversationId, cachedConversation(conversationId))) : undefined,
        userMessageId: null,
        steps: [],
        phase: "sending",
        startedAt: performance.now(),
        activity: null,
        end: null,
        stored: null,
      };
      commit({
        ...snapshot,
        runningById: { ...snapshot.runningById, [conversationId]: run },
        runningIds: [...snapshot.runningIds, conversationId],
        runs: { ...snapshot.runs, [conversationId]: [...(snapshot.runs[conversationId] ?? []), run] },
        sendError: without(snapshot.sendError, conversationId),
        ...withoutCondensing(conversationId),
      });
      void execute({ run });
    },
    condense(conversationId) {
      if (snapshot.condensing[conversationId] === "working") return;
      if (conversationId in snapshot.runningById) {
        commit({ ...snapshot, sendError: { ...snapshot.sendError, [conversationId]: { code: "chat_busy" } } });
        return;
      }
      const now = performance.now();
      commit({
        ...snapshot,
        condensing: { ...snapshot.condensing, [conversationId]: "working" },
        condensingHeard: { ...snapshot.condensingHeard, [conversationId]: { startedAt: now, at: now } },
        sendError: without(snapshot.sendError, conversationId),
      });
      void executeCondense(conversationId);
    },
    stop(conversationId) {
      const running = current.get(conversationId);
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
      const running = current.get(conversationId);
      if (running) {
        current.delete(conversationId);
        if (running.ref.run.phase !== "done") update(running.ref, { end: STOPPED, phase: "done" });
      }
      stoppedAt.delete(conversationId);
      reads.delete(conversationId);
      saves.referencesOnly.delete(conversationId);
      saves.writeMode.delete(conversationId);
      stopWritingReads(conversationId);
      commit({
        ...snapshot,
        runs: without(snapshot.runs, conversationId),
        drafts: without(snapshot.drafts, conversationId),
        sendError: without(snapshot.sendError, conversationId),
        referencesOnly: without(snapshot.referencesOnly, conversationId),
        writeMode: without(snapshot.writeMode, conversationId),
        ...withoutCondensing(conversationId),
      });
    },
    abortRunning,
    showOnScreen(conversationId) {
      views.set(conversationId, (views.get(conversationId) ?? 0) + 1);
      watchVisibility(true);
      watchCache(true);
      refreshOnScreen();
      let shown = true;
      return () => {
        if (!shown) return;
        shown = false;
        const n = (views.get(conversationId) ?? 0) - 1;
        if (n > 0) views.set(conversationId, n);
        else views.delete(conversationId);
        if (views.size === 0) {
          watchVisibility(false);
          watchCache(false);
        }
        refreshOnScreen();
      };
    },
    markRead,
    setReferencesOnly: (conversationId, value) => saveSetting(conversationId, "referencesOnly", value),
    setWriteMode: (conversationId, value) => saveSetting(conversationId, "writeMode", value),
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

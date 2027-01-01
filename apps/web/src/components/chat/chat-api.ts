import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  AI_CHAT_SSE_EVENTS,
  CHAT_EDIT_REASONS,
  CHAT_EDIT_STATES,
  SEARCH_GROUP_KINDS,
  type ChatActivityEvent,
  type ChatActivityState,
  type ChatConversationDto,
  type ChatConversationEvent,
  type ChatConversationsDeleteResultDto,
  type ChatConversationSummaryDto,
  type ChatConversationUpdateDto,
  type ChatDeltaEvent,
  type ChatEditReason,
  type ChatEditState,
  type ChatEndCode,
  type ChatEndEvent,
  type ChatMessageDto,
  type ChatMessageStatus,
  type ChatNoteEditsDto,
  type ChatNoteDto,
  type ChatNoteReason,
  type ChatReadCut,
  type ChatStatusDto,
  type ChatSummaryDto,
  type ChatToolDisplay,
  type ChatToolEvent,
  type ChatUsageDto,
  type ChatWriteMode,
  type NoteReferenceDto,
  type SearchGroupKind,
} from "@knotebook/shared";
import { chatKeys, useChatQueryRetry } from "@/api/ai-chat-status";
import { api, ApiFail } from "@/api/client";
import type { ReferenceTargetBody } from "@/api/references";
import { readSseFrames } from "@/api/sse-frame";
import { editKeys } from "@/components/ai-edits/edits-api";

const BASE = "/api/ai/chat";
const conversationPath = (id: string) => `${BASE}/conversations/${encodeURIComponent(id)}`;
const referencesPath = (id: string) => `${conversationPath(id)}/references`;

export function fetchConversations(signal?: AbortSignal, noteId?: string): Promise<ChatConversationSummaryDto[]> {
  const path = noteId === undefined ? `${BASE}/conversations` : `${BASE}/conversations?note=${encodeURIComponent(noteId)}`;
  return api<{ conversations: ChatConversationSummaryDto[] }>(path, { signal }).then((body) => body.conversations);
}

/** With `noteId`, the new conversation starts with that note as its only reference. Without `referencesOnly` or `writeMode`, the server takes the person's default. */
export function createConversation(o: { noteId?: string; referencesOnly?: boolean; writeMode?: ChatWriteMode } = {}): Promise<{ id: string }> {
  return api<{ id: string }>(`${BASE}/conversations`, {
    method: "POST",
    body: JSON.stringify({ note_id: o.noteId, references_only: o.referencesOnly, write_mode: o.writeMode }),
  });
}

export function fetchConversation(id: string, signal?: AbortSignal): Promise<ChatConversationDto> {
  return api<ChatConversationDto>(conversationPath(id), { signal }).then(checkedConversation);
}

/** The server trims the title and refuses an empty one, one over 200 UTF-16 units, and any line break. */
export function updateConversation(id: string, change: { title?: string; referencesOnly?: boolean; writeMode?: ChatWriteMode }): Promise<ChatConversationUpdateDto> {
  return api<ChatConversationUpdateDto>(conversationPath(id), {
    method: "PATCH",
    body: JSON.stringify({ title: change.title, references_only: change.referencesOnly, write_mode: change.writeMode }),
  });
}

export function deleteConversation(id: string): Promise<void> {
  return api<void>(conversationPath(id), { method: "DELETE" });
}

/** One request for any number of conversations: per-item deletes would run into the edit rate limit partway through. */
export function deleteConversations(ids: readonly string[]): Promise<ChatConversationsDeleteResultDto> {
  return api<ChatConversationsDeleteResultDto>(`${BASE}/conversations/delete`, { method: "POST", body: JSON.stringify({ ids }) });
}

/** The server clears the mark only if no answer was stored after `messageId`, so an id read from an old copy clears nothing newer. */
export function markConversationRead(id: string, messageId: string): Promise<void> {
  return api<void>(`${conversationPath(id)}/read`, { method: "POST", body: JSON.stringify({ message_id: messageId }) });
}

export function fetchConversationReferences(id: string, signal?: AbortSignal): Promise<NoteReferenceDto[]> {
  return api<{ references: NoteReferenceDto[] }>(referencesPath(id), { signal }).then((body) => body.references);
}

/** Notes the asker can read, and items of the asker's personal library; anything else is refused whole. */
export function addConversationReferences(id: string, targets: ReferenceTargetBody[]): Promise<NoteReferenceDto[]> {
  return api<{ references: NoteReferenceDto[] }>(referencesPath(id), { method: "POST", body: JSON.stringify({ targets }) }).then(
    (body) => body.references,
  );
}

export function removeConversationReference(id: string, referenceId: string): Promise<void> {
  return api<void>(`${referencesPath(id)}/${encodeURIComponent(referenceId)}`, { method: "DELETE" });
}

export function useConversationsQuery(userId: string, options: { enabled?: boolean; refetchOnMount?: boolean } = {}) {
  const retry = useChatQueryRetry();
  return useQuery<ChatConversationSummaryDto[], ApiFail>({
    queryKey: chatKeys.conversations(userId),
    queryFn: ({ signal }) => fetchConversations(signal),
    enabled: options.enabled ?? true,
    refetchOnMount: options.refetchOnMount ?? true,
    retry,
  });
}

export function useNoteConversationsQuery(userId: string, noteId: string, options: { enabled?: boolean } = {}) {
  const retry = useChatQueryRetry();
  return useQuery<ChatConversationSummaryDto[], ApiFail>({
    queryKey: chatKeys.noteConversations(userId, noteId),
    queryFn: ({ signal }) => fetchConversations(signal, noteId),
    enabled: options.enabled ?? true,
    retry,
  });
}

export function useConversationQuery(userId: string, id: string, options: { enabled?: boolean } = {}) {
  const retry = useChatQueryRetry();
  return useQuery<ChatConversationDto, ApiFail>({
    queryKey: chatKeys.conversation(userId, id),
    queryFn: ({ signal }) => fetchConversation(id, signal),
    enabled: options.enabled ?? true,
    retry,
  });
}

export function useConversationReferencesQuery(userId: string, id: string, options: { enabled?: boolean } = {}) {
  const retry = useChatQueryRetry();
  return useQuery<NoteReferenceDto[], ApiFail>({
    queryKey: chatKeys.references(userId, id),
    queryFn: ({ signal }) => fetchConversationReferences(id, signal),
    enabled: options.enabled ?? true,
    retry,
  });
}

export function useCreateNoteConversationMutation(userId: string, noteId: string) {
  const queryClient = useQueryClient();
  return useMutation<{ id: string }, ApiFail, void>({
    mutationFn: () => createConversation({ noteId }),
    // A prefix match: the sidebar's list and every note's list.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: chatKeys.conversations(userId) }),
  });
}

/** Only the per-note lists: which conversations a note is in changes with references, the sidebar's list doesn't. */
function invalidateNoteConversationLists(queryClient: QueryClient, userId: string): Promise<void> {
  const prefix = chatKeys.conversations(userId);
  return queryClient.invalidateQueries({ queryKey: prefix, predicate: (q) => q.queryKey.length > prefix.length });
}

export function rereadAfterDelete(queryClient: QueryClient, userId: string): void {
  // The changes a conversation suggested are deleted with it, and a note open beside it may show them.
  void queryClient.invalidateQueries({ queryKey: editKeys.all });
  // While chat can't answer, whether the person has a conversation left decides whether chat is shown at all.
  const queryKey = chatKeys.status(userId);
  if (queryClient.getQueryData<ChatStatusDto>(queryKey)?.available === false) void queryClient.invalidateQueries({ queryKey });
}

export function useDeleteConversationMutation(userId: string) {
  const queryClient = useQueryClient();
  return useMutation<void, ApiFail, string>({
    mutationFn: (id) => deleteConversation(id),
    onSuccess: async (_data, id) => {
      queryClient.removeQueries({ queryKey: chatKeys.conversation(userId, id) });
      queryClient.removeQueries({ queryKey: chatKeys.references(userId, id) });
      await queryClient.invalidateQueries({ queryKey: chatKeys.conversations(userId) });
    },
  });
}

export function useRenameConversationMutation(userId: string, id: string) {
  const queryClient = useQueryClient();
  return useMutation<{ title: string }, ApiFail, string>({
    mutationFn: (title) => updateConversation(id, { title }).then((saved) => ({ title: saved.title ?? title })),
    onSuccess: ({ title }) => {
      queryClient.setQueryData<ChatConversationDto>(chatKeys.conversation(userId, id), (old) => (old === undefined ? old : { ...old, title }));
      // No cancelQueries: the same query carries the messages, and cancelling the refetch an answer's end started would revert it.
      // Invalidating drops a fetch that began before the PATCH and starts a new one, so it cannot bring the old title back.
      void queryClient.invalidateQueries({ queryKey: chatKeys.conversation(userId, id) });
      void queryClient.invalidateQueries({ queryKey: chatKeys.conversations(userId) });
    },
  });
}

export function useAddConversationReferencesMutation(userId: string, id: string) {
  const queryClient = useQueryClient();
  return useMutation<NoteReferenceDto[], ApiFail, ReferenceTargetBody[]>({
    mutationFn: (targets) => addConversationReferences(id, targets),
    onSuccess: async (references) => {
      queryClient.setQueryData(chatKeys.references(userId, id), references);
      await Promise.all([
        // The note-search keys sit under this one, so their `referenced` marks are refetched too.
        queryClient.invalidateQueries({ queryKey: chatKeys.references(userId, id) }),
        invalidateNoteConversationLists(queryClient, userId),
      ]);
    },
  });
}

export function useRemoveConversationReferenceMutation(userId: string, id: string) {
  const queryClient = useQueryClient();
  return useMutation<void, ApiFail, string>({
    mutationFn: (referenceId) => removeConversationReference(id, referenceId),
    onSuccess: async () => {
      await Promise.all([queryClient.invalidateQueries({ queryKey: chatKeys.references(userId, id) }), invalidateNoteConversationLists(queryClient, userId)]);
    },
  });
}

export type ChatStreamEvent =
  | { type: "conversation"; data: ChatConversationEvent }
  | { type: "delta"; data: ChatDeltaEvent }
  | { type: "tool"; data: ChatToolEvent }
  | { type: "activity"; data: ChatActivityEvent }
  | { type: "end"; data: ChatEndEvent };

export interface ChatAnswering {
  id: string;
  title: string | null;
}

/** A refusal before the stream started; `reason` is set only with `ai_chat_unavailable`, `answering` only with `chat_answering_limit`. */
export class ChatSendFail extends ApiFail {
  reason?: ChatStatusDto["reason"];
  answering?: ChatAnswering[];
}

const STATUS_REASONS: ReadonlySet<string> = new Set<NonNullable<ChatStatusDto["reason"]>>(["no_model", "anthropic_only", "not_checked", "reading_unavailable"]);
const ACTIVITY_STATES: ReadonlySet<string> = new Set<ChatActivityState>(["waiting", "thinking", "reading", "drafting", "preparing", "condensing"]);
const MESSAGE_STATUSES: ReadonlySet<string> = new Set<ChatMessageStatus>(["complete", "stopped", "error"]);
const END_CODES: ReadonlySet<string> = new Set<ChatEndCode>([
  "step_limit",
  "time_limit",
  "idle_timeout",
  "answer_limit",
  "upstream_length",
  "aborted",
  "upstream_error",
  "empty_answer",
  "provider_unavailable",
  "too_many_requests",
  "save_failed",
  "internal",
]);
const FAILED_REASONS: ReadonlySet<string> = new Set<string>([
  "not_found",
  "too_many_requests",
  "invalid_arguments",
  "budget_exhausted",
  "unknown_tool",
  "internal",
  "section_not_found",
  "out_of_scope",
]);
const ATTACHMENT_REASONS: ReadonlySet<string> = new Set<string>(["pending", "unsupported", "failed"]);
const NOTE_STATES: ReadonlySet<string> = new Set<ChatNoteDto["state"]>(["draft", "created", "dropped"]);
const NOTE_REASONS: ReadonlySet<string> = new Set<ChatNoteReason>(["group_unknown", "group_no_create", "site_off", "group_not_named", "group_first", "limit", "failed"]);
const USAGE_UNITS: ReadonlySet<string> = new Set<ChatUsageDto["unit"]>(["token", "char"]);
const CONDENSE_STATES: ReadonlySet<string> = new Set<ChatUsageDto["condense"]>(["ready", "single", "done"]);
const READ_CUTS: ReadonlySet<string> = new Set<ChatReadCut>(["room", "calls", "time"]);

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const FILE_UNITS: ReadonlySet<string> = new Set(["page", "slide", "sheet", "section"]);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isBool = (v: unknown): v is boolean => typeof v === "boolean";

function sendFail(status: number, body: unknown): ChatSendFail {
  const error = isObject(body) ? body.error : undefined;
  if (!isObject(error) || !isStr(error.code) || !isStr(error.message)) {
    return new ChatSendFail(status, "internal", "Unexpected error response from server");
  }
  const fail = new ChatSendFail(status, error.code, error.message);
  if (isStr(error.reason) && STATUS_REASONS.has(error.reason)) fail.reason = error.reason as ChatStatusDto["reason"];
  if (error.code === "chat_answering_limit" && Array.isArray(error.answering)) {
    fail.answering = error.answering.flatMap((a: unknown) =>
      isObject(a) && isStr(a.id) && (a.title === null || isStr(a.title)) ? [{ id: a.id, title: a.title }] : [],
    );
  }
  return fail;
}

function isReferenceCounts(d: Fields): boolean {
  return isCount(d.notes) && isCount(d.files) && isCount(d.links) && isCount(d.inaccessible) && isBool(d.more);
}

/** The step list renders these fields as they are, so a display of an unknown kind or shape is dropped rather than shown half-filled. */
function isToolDisplay(d: unknown): d is ChatToolDisplay {
  if (!isObject(d)) return false;
  switch (d.kind) {
    case "conversation_references":
      return isReferenceCounts(d);
    case "no_references":
      return true;
    case "search":
      return (
        isStr(d.query) &&
        (d.count === undefined || isCount(d.count)) &&
        (d.attachments === undefined || isCount(d.attachments)) &&
        (d.library === undefined || isCount(d.library)) &&
        (d.incomplete === undefined || (Array.isArray(d.incomplete) && d.incomplete.every(isStr)))
      );
    case "search_file":
      return isStr(d.fileName) && isStr(d.query) && isCount(d.count) && (d.noteId === null || isStr(d.noteId)) && (d.source === "attachment" || d.source === "library");
    case "list":
      return isCount(d.count);
    case "outline":
    case "section":
      return isStr(d.noteId) && isStr(d.title);
    case "sections":
      return isStr(d.noteId) && isStr(d.title) && isCount(d.count);
    case "references":
      return isStr(d.noteId) && isStr(d.title) && isReferenceCounts(d);
    case "attachment":
      return (
        isStr(d.noteId) &&
        isStr(d.title) &&
        isStr(d.fileName) &&
        isBool(d.readable) &&
        (d.reason === undefined || (isStr(d.reason) && ATTACHMENT_REASONS.has(d.reason)))
      );
    case "reference_file":
      return (
        ((d.noteId === null && d.title === null) || (isStr(d.noteId) && isStr(d.title))) &&
        isStr(d.fileName) &&
        isBool(d.readable) &&
        (d.reason === undefined || (isStr(d.reason) && ATTACHMENT_REASONS.has(d.reason)))
      );
    case "failed":
      return isStr(d.reason) && FAILED_REASONS.has(d.reason);
    default:
      return false;
  }
}

const isNoteFile = (f: unknown) =>
  isObject(f) && isStr(f.fileName) && isStr(f.unit) && FILE_UNITS.has(f.unit) && isCount(f.parts) && isCount(f.read) && (f.partly === undefined || isCount(f.partly)) && (f.noText === undefined || isCount(f.noText)) && (f.cut === undefined || f.cut === true);

/** Null for a shape the card can't draw. A reason or files this page doesn't know are left out: the card works without them. */
function toNote(d: unknown): ChatNoteDto | null {
  if (!isObject(d) || !isStr(d.id) || !isStr(d.state) || !NOTE_STATES.has(d.state) || !isStr(d.title)) return null;
  if (!isCount(d.leftOut) || !isCount(d.unavailableSources) || !Array.isArray(d.sources)) return null;
  if (!d.sources.every((s: unknown) => isObject(s) && isStr(s.noteId) && isStr(s.title) && (s.groupId === null || isStr(s.groupId)))) return null;
  if (d.group !== null && !(isObject(d.group) && isStr(d.group.id) && isStr(d.group.name) && isCount(d.group.members))) return null;
  if (d.markdown !== undefined && !isStr(d.markdown)) return null;
  if (d.note !== undefined && !(isObject(d.note) && isStr(d.note.id) && isStr(d.note.path) && isBool(d.note.trashed) && isBool(d.note.canDelete))) return null;
  const { reason, files, ...rest } = d;
  return {
    ...rest,
    ...(isStr(reason) && NOTE_REASONS.has(reason) ? { reason } : {}),
    ...(Array.isArray(files) && files.every(isNoteFile) ? { files } : {}),
  } as unknown as ChatNoteDto;
}

const EDIT_STATES: ReadonlySet<string> = new Set<ChatEditState>(CHAT_EDIT_STATES);
const EDIT_REASONS: ReadonlySet<string> = new Set<ChatEditReason>(CHAT_EDIT_REASONS);

function isEditPlace(p: unknown): boolean {
  return isObject(p) && isStr(p.id) && isStr(p.state) && EDIT_STATES.has(p.state) && (p.blockId === null || isStr(p.blockId)) && isBool(p.canRevert) && (p.section === undefined || isStr(p.section));
}

function isEditedNote(n: unknown): boolean {
  return isObject(n) && isStr(n.id) && isStr(n.title) && isStr(n.path) && (n.groupName === null || isStr(n.groupName)) && isBool(n.own) && isBool(n.canEdit);
}

/** A place in a state this page doesn't know is left out, and so is a note left with none; a reason it doesn't know is dropped. */
function toEdits(d: unknown): ChatNoteEditsDto[] | undefined {
  if (!Array.isArray(d)) return undefined;
  const edits = d.flatMap((e: unknown) => {
    if (!isObject(e) || !isBool(e.automatic) || !isCount(e.leftOut) || !Array.isArray(e.places)) return [];
    if (e.note !== undefined && !isEditedNote(e.note)) return [];
    const places = e.places.filter(isEditPlace);
    if (places.length === 0) return [];
    const { reason, ...rest } = e;
    return [{ ...rest, places, ...(isStr(reason) && EDIT_REASONS.has(reason) ? { reason } : {}) } as unknown as ChatNoteEditsDto];
  });
  return edits.length > 0 ? edits : undefined;
}

function toUsage(d: unknown): ChatUsageDto | undefined {
  if (!isObject(d) || !isStr(d.unit) || !USAGE_UNITS.has(d.unit) || !isStr(d.condense) || !CONDENSE_STATES.has(d.condense)) return undefined;
  // The ring divides by `limit`.
  if (!isCount(d.limit) || d.limit === 0 || !isCount(d.total) || !isBool(d.reported)) return undefined;
  const parts = d.parts;
  if (!isObject(parts) || !isCount(parts.fixed) || !isCount(parts.memory) || !isCount(parts.question) || !isCount(parts.read)) return undefined;
  return {
    unit: d.unit as ChatUsageDto["unit"],
    limit: d.limit,
    total: d.total,
    parts: { fixed: parts.fixed, memory: parts.memory, question: parts.question, read: parts.read },
    reported: d.reported,
    condense: d.condense as ChatUsageDto["condense"],
    ...(d.summary === true ? { summary: true } : {}),
    ...(d.estimatedAfterCondensing === true ? { estimatedAfterCondensing: true } : {}),
  };
}

function toSummary(d: unknown): ChatSummaryDto | undefined {
  if (!isObject(d) || !isStr(d.throughMessageId) || !isStr(d.text) || !isCount(d.skipped)) return undefined;
  if (!Array.isArray(d.sources) || !d.sources.every((s: unknown) => isObject(s) && isStr(s.noteId) && isStr(s.title))) return undefined;
  if (!Array.isArray(d.fileNames) || !d.fileNames.every(isStr)) return undefined;
  return d as unknown as ChatSummaryDto;
}

function toOmitted(d: unknown): ChatConversationDto["omitted"] {
  return isObject(d) && isStr(d.throughMessageId) && isCount(d.count) && d.count > 0 ? { throughMessageId: d.throughMessageId, count: d.count } : undefined;
}

function toSearchCut(d: unknown): SearchGroupKind[] | undefined {
  const kinds = Array.isArray(d) ? SEARCH_GROUP_KINDS.filter((kind) => d.includes(kind)) : [];
  return kinds.length > 0 ? kinds : undefined;
}

function checkedMessage(message: ChatMessageDto): ChatMessageDto {
  if (message.edits === undefined && message.readCut === undefined && message.searchCut === undefined) return message;
  const { edits, readCut, searchCut, ...rest } = message;
  const checked = toEdits(edits);
  const cut = toSearchCut(searchCut);
  return {
    ...rest,
    ...(checked === undefined ? {} : { edits: checked }),
    ...(isStr(readCut) && READ_CUTS.has(readCut) ? { readCut } : {}),
    ...(cut === undefined ? {} : { searchCut: cut }),
  };
}

/** A field this page can't draw is left out; the rest of the conversation is still shown. */
function checkedConversation(conversation: ChatConversationDto): ChatConversationDto {
  const { usage, summary, omitted, messages, ...rest } = conversation;
  const checked = { usage: toUsage(usage), summary: toSummary(summary), omitted: toOmitted(omitted) };
  return {
    ...rest,
    messages: messages.map(checkedMessage),
    ...(checked.usage === undefined ? {} : { usage: checked.usage }),
    ...(checked.summary === undefined ? {} : { summary: checked.summary }),
    ...(checked.omitted === undefined ? {} : { omitted: checked.omitted }),
  };
}

function toStreamEvent(event: string, d: unknown): ChatStreamEvent | null {
  if (!isObject(d)) return null;
  switch (event) {
    case AI_CHAT_SSE_EVENTS.conversation:
      return isStr(d.id) && (d.title === null || isStr(d.title)) && isStr(d.userMessageId)
        ? { type: "conversation", data: { id: d.id, title: d.title, userMessageId: d.userMessageId } }
        : null;
    case AI_CHAT_SSE_EVENTS.delta:
      return isCount(d.step) && isStr(d.text) ? { type: "delta", data: { step: d.step, text: d.text } } : null;
    case AI_CHAT_SSE_EVENTS.tool:
      return isCount(d.step) && isToolDisplay(d.display) ? { type: "tool", data: { step: d.step, display: d.display } } : null;
    case AI_CHAT_SSE_EVENTS.activity:
      if (!isStr(d.state) || !ACTIVITY_STATES.has(d.state)) return null;
      return { type: "activity", data: { state: d.state as ChatActivityState, ...(isStr(d.title) ? { title: d.title } : {}) } };
    case AI_CHAT_SSE_EVENTS.end: {
      // `code` is left out, never null, when the answer is complete.
      if (!(d.messageId === null || isStr(d.messageId)) || !isStr(d.status) || !MESSAGE_STATUSES.has(d.status)) return null;
      if (d.code !== undefined && !(isStr(d.code) && END_CODES.has(d.code))) return null;
      const data: ChatEndEvent = { messageId: d.messageId, status: d.status as ChatMessageStatus };
      if (d.code !== undefined) data.code = d.code as ChatEndCode;
      const note = toNote(d.note);
      if (note !== null) data.note = note;
      const edits = toEdits(d.edits);
      if (edits !== undefined) data.edits = edits;
      const usage = toUsage(d.usage);
      if (usage !== undefined) data.usage = usage;
      const searchCut = toSearchCut(d.searchCut);
      if (searchCut !== undefined) data.searchCut = searchCut;
      return { type: "end", data };
    }
    default:
      return null;
  }
}

/**
 * Resolves "ended" after an `end` event, "closed" when the stream closes without one. Throws ChatSendFail before the stream starts;
 * an abort rejects with the signal's error.
 * Not `api()`: a 2xx response is an event stream. Sets what `api()` would: `Content-Type: application/json` (else the server's
 * CSRF hook answers 415) and `credentials: "include"`.
 */
export async function streamChatQuestion(o: {
  conversationId: string;
  question: string;
  /** For this question only; without it the conversation's own value counts. */
  referencesOnly?: boolean;
  /** Without it the model can't write a note. A server from before it refuses the key, so it is given only when the status has `writing`. */
  writeMode?: ChatWriteMode;
  /** The model may suggest changes to notes. Like `noteId`, given only when the status has `edits`: an older server refuses the key. */
  edits?: true;
  /** The note the question is asked beside. */
  noteId?: string;
  signal: AbortSignal;
  onEvent: (e: ChatStreamEvent) => void;
}): Promise<"ended" | "closed"> {
  const response = await fetch(`${BASE}/questions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    signal: o.signal,
    body: JSON.stringify({ conversation_id: o.conversationId, question: o.question, references_only: o.referencesOnly, write_mode: o.writeMode, edits: o.edits, note_id: o.noteId }),
  });
  return readEventStream(response, (event, data) => {
    const parsed = toStreamEvent(event, data);
    if (parsed === null) return false;
    o.onEvent(parsed);
    return parsed.type === "end";
  });
}

/** Throws ChatSendFail for a refusal. "ended" once `onFrame` returns true. */
async function readEventStream(response: Response, onFrame: (event: string, data: unknown) => boolean): Promise<"ended" | "closed"> {
  if (!response.ok) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    throw sendFail(response.status, body);
  }
  const reader = response.body?.getReader();
  if (!reader) return "closed";
  try {
    const result = await readSseFrames(reader, (frame) => onFrame(frame.event, frame.data));
    return result === "stopped" ? "ended" : "closed";
  } catch (err) {
    // Left open, the response keeps the server busy with the conversation, and the next request gets chat_busy.
    void reader.cancel().catch(() => undefined);
    throw err;
  }
}

/** Like the shared ChatCondenseEndEvent, but a field this page can't draw is left out. */
export type ChatCondenseResult = { ok: true; usage?: ChatUsageDto; summary?: ChatSummaryDto } | { ok: false };

function toCondenseResult(d: unknown): ChatCondenseResult | null {
  if (!isObject(d) || !isBool(d.ok)) return null;
  if (!d.ok) return { ok: false };
  const usage = toUsage(d.usage);
  const summary = toSummary(d.summary);
  return { ok: true, ...(usage === undefined ? {} : { usage }), ...(summary === undefined ? {} : { summary }) };
}

/** Condenses the earlier conversation. Resolves "closed" when the stream closes without `end`; refusals and aborts as `streamChatQuestion`. */
export async function streamChatCondense(o: {
  conversationId: string;
  signal: AbortSignal;
  /** Each time the server says it is still at work. */
  onActivity: () => void;
}): Promise<ChatCondenseResult | "closed"> {
  // No body, so no Content-Type: the server refuses an empty JSON body.
  const response = await fetch(`${conversationPath(o.conversationId)}/condense`, { method: "POST", credentials: "include", signal: o.signal });
  let result: ChatCondenseResult | null = null;
  await readEventStream(response, (event, data) => {
    if (event === AI_CHAT_SSE_EVENTS.activity) {
      if (isObject(data) && data.state === "condensing") o.onActivity();
      return false;
    }
    if (event !== AI_CHAT_SSE_EVENTS.end) return false;
    result = toCondenseResult(data);
    return result !== null;
  });
  return result ?? "closed";
}

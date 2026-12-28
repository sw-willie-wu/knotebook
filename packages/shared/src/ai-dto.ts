import type { AiActionKind } from "./ai.js";

export const AI_SSE_EVENTS = { delta: "delta", done: "done", error: "error" } as const;
export interface AiSseErrorPayload {
  code: string;
  message: string;
}

export interface AiActionDto {
  id: string;
  name: string;
  applyMode: "direct" | "preview";
  kind: AiActionKind;
}

export interface PersonalAiActionDto {
  id: string;
  name: string;
  instruction: string;
}

export interface AdminAiProviderDto {
  id: string;
  name: string;
  type: "openai_compatible" | "anthropic";
  baseUrl: string;
  enabled: boolean;
  hasKey: boolean;
  degraded: boolean;
  createdAt: string;
}

export type ToolCheckResult = "supported" | "unsupported" | "inconclusive";

export interface AdminAiModelDto {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string;
  purpose: "chat";
  isDefault: boolean;
  enabled: boolean;
  createdAt: string;
  toolCheck: { result: ToolCheckResult; checkedAt: string; stale: boolean } | null;
}

export interface AdminAiActionDto {
  id: string;
  name: string;
  systemPrompt: string;
  userTemplate: string;
  modelId: string | null;
  applyMode: "direct" | "preview";
  sortOrder: number;
  enabled: boolean;
  builtin: boolean;
  kind: AiActionKind;
}

export type ChatMessageStatus = "complete" | "stopped" | "error";
export type ChatEndCode =
  | "step_limit"
  | "time_limit"
  | "idle_timeout"
  | "answer_limit"
  | "upstream_length"
  | "aborted"
  | "upstream_error"
  | "empty_answer"
  | "provider_unavailable"
  | "too_many_requests"
  | "save_failed"
  | "internal";
export type ChatFailedReason = "not_found" | "too_many_requests" | "invalid_arguments" | "budget_exhausted" | "unknown_tool" | "internal" | "section_not_found" | "out_of_scope";
export type ChatToolDisplay =
  | { kind: "conversation_references"; notes: number; files: number; links: number; inaccessible: number; more: boolean }
  | { kind: "no_references" }
  | { kind: "search"; query: string; count: number }
  | { kind: "list"; count: number }
  | { kind: "outline" | "section"; noteId: string; title: string }
  | { kind: "sections"; noteId: string; title: string; count: number }
  | { kind: "references"; noteId: string; title: string; notes: number; files: number; links: number; inaccessible: number; more: boolean }
  | { kind: "attachment"; noteId: string; title: string; fileName: string; readable: boolean; reason?: "pending" | "unsupported" | "failed" }
  | { kind: "reference_file"; noteId: string | null; title: string | null; fileName: string; readable: boolean; reason?: "pending" | "unsupported" | "failed" }
  | { kind: "failed"; reason: ChatFailedReason }
  /** Only in a stored record: a note or file the reader can't open now. `readable` is false when its text couldn't be read at the time either. */
  | { kind: "unavailable"; target: "note" | "file"; readable: boolean };

export const AI_CHAT_SSE_EVENTS = { conversation: "conversation", delta: "delta", tool: "tool", activity: "activity", end: "end" } as const;
export interface ChatConversationEvent { id: string; title: string | null; userMessageId: string }
export interface ChatDeltaEvent { step: number; text: string }
export interface ChatToolEvent { step: number; display: ChatToolDisplay }
/** `waiting`: a request was just sent to the model. `thinking`: the model is sending something other than answer text. `reading`: the server is running a read. */
export type ChatActivityState = "waiting" | "thinking" | "reading";
export interface ChatActivityEvent { state: ChatActivityState }
/** `messageId` is null only with `save_failed`, when no answer was stored. */
export interface ChatEndEvent { messageId: string | null; status: ChatMessageStatus; code?: ChatEndCode }
export interface ChatStatusDto { enabled: boolean; available: boolean; reason?: "no_model" | "anthropic_only" | "not_checked" | "reading_unavailable"; questionMaxChars: number; answeringMax: number; referencesOnlyByDefault?: true;
  /** Given only while chat is on and can't answer: whether the person has a conversation of their own. */
  hasConversations?: boolean }
export interface ChatConversationSummaryDto { id: string; title: string | null; updatedAt: string; unread: boolean }
/** One step of a stored record: the text the model wrote before it read, and what it read. */
export interface ChatRecordStepDto { step: number; text: string; tools: ChatToolDisplay[] }
/** `cut`: the record was too long to keep whole and ends early; `reads` is how many reads are missing. */
export interface ChatRecordDto { steps: ChatRecordStepDto[]; cut?: { reads: number } }
/** `sources` holds only the notes the reader can open now, in the stored order; the rest are only counted in `unavailableSources`. */
export interface ChatMessageDto { id: string; role: "user" | "assistant"; text: string; status: ChatMessageStatus; code?: ChatEndCode; createdAt: string; sources: Array<{ noteId: string; title: string }>; unavailableSources: number; withoutReferences?: true; record?: ChatRecordDto }
export interface ChatConversationDto { id: string; title: string | null; referencesOnly: boolean; messages: ChatMessageDto[] }
export interface ChatConversationUpdateDto { id: string; title: string | null; referencesOnly: boolean }
/** `not_found` covers an id that doesn't exist and one that belongs to someone else. */
export interface ChatConversationsDeleteResultDto { deleted: string[]; skipped: Array<{ id: string; reason: "chat_busy" | "not_found" }> }
export interface AiChatSettingsDto { enabled: boolean; retentionDays: number | null }

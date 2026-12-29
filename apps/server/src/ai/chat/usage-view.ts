import type { ChatConversationDto, ChatSummaryDto, ChatUsageDto } from "@knotebook/shared";
import { condenseState, type StoredSummary, type TurnOutline } from "./context.js";
import { usageRatio } from "./meter.js";
import { readFileNames, type ChatReadLookup } from "./record-view.js";
import type { StoredReadRecord } from "./record.js";
import { chatUsageDto, type StoredUsage } from "./stored-usage.js";

/** A stored message; `usage` null for a question and for an answer without one. */
export type MessageUsage = TurnOutline & { usage: StoredUsage | null };

export const newestUsage = (messages: readonly MessageUsage[]): StoredUsage | null => messages.findLast(m => m.usage !== null)?.usage ?? null;

/** Tokens per estimated token, by the model's newest report in this conversation; 1 without one. */
export function carriedRatio(messages: readonly MessageUsage[], modelId: string): number {
  const usage = messages.findLast(m => m.usage?.modelId === modelId && m.usage.reported)?.usage;
  if (!usage) return 1;
  const { fixed, memory, question, read } = usage.parts;
  return usageRatio(usage.total, fixed + memory + question + read);
}

/** `messages` is the whole conversation, oldest first. */
export function conversationUsage(messages: readonly MessageUsage[], summary: (StoredSummary & { usage: StoredUsage | null }) | null): ChatUsageDto | undefined {
  const condense = condenseState(messages, summary);
  const last = messages.findLast(m => m.usage !== null);
  // Condensing by hand is newer than every answer up to `atSeq`.
  if (summary !== null && summary.usage !== null && (last === undefined || last.seq <= summary.atSeq)) return chatUsageDto(summary.usage, { condense, estimatedAfterCondensing: true });
  return last === undefined ? undefined : chatUsageDto(last.usage!, { condense });
}

/** What the newest request left out, as far as the summary doesn't stand for it. */
export function omittedMessages(messages: ReadonlyArray<MessageUsage & { id: string }>, summary: StoredSummary | null): ChatConversationDto["omitted"] {
  const through = newestUsage(messages)?.omittedThroughSeq ?? 0;
  const omitted = messages.filter(m => m.seq > (summary?.throughSeq ?? 0) && m.seq <= through);
  return omitted.length === 0 ? undefined : { throughMessageId: omitted.at(-1)!.id, count: omitted.length };
}

/** `lookup` covers the sources and records of `messages`; what the reader can't open now is left out. */
export function chatSummaryDto(
  summary: StoredSummary,
  messages: ReadonlyArray<{ id: string; seq: number; sourceNoteIds: readonly string[]; readRecord: StoredReadRecord | null }>,
  lookup: ChatReadLookup,
): ChatSummaryDto | undefined {
  const last = messages.findLast(m => m.seq <= summary.throughSeq);
  if (last === undefined) return undefined;
  const covered = messages.filter(m => m.seq >= summary.fromSeq && m.seq <= summary.throughSeq);
  return {
    throughMessageId: last.id,
    text: summary.text,
    skipped: messages.filter(m => m.seq < summary.fromSeq).length,
    sources: [...new Set(covered.flatMap(m => m.sourceNoteIds))].flatMap(noteId => {
      const title = lookup.notes.get(noteId)?.title;
      return title === undefined ? [] : [{ noteId, title }];
    }),
    fileNames: [...new Set(covered.flatMap(m => (m.readRecord === null ? [] : readFileNames(m.readRecord, lookup))))],
  };
}

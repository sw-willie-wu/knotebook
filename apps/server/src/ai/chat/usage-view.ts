import type { ChatConversationDto, ChatSummaryDto, ChatUsageDto } from "@knotebook/shared";
import { measure } from "./budget.js";
import { buildCondensedHistory, condenseState, type SeqTurn, type StoredSummary, type TurnOutline } from "./context.js";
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
  if (summary?.usage && condensedByHandSince(summary, last?.seq ?? 0)) return chatUsageDto(summary.usage, { condense, estimatedAfterCondensing: true });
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

/** Whether the summary was made by hand after the answer at `seq`. */
export const condensedByHandSince = (summary: (StoredSummary & { usage: StoredUsage | null }) | null, seq: number): boolean =>
  summary !== null && summary.usage !== null && summary.atSeq >= seq;

const SKIPPED_AFTER_FAILURE = 1;
const SKIPPED_AFTER_FAILURES = 5;

/**
 * Whether the next question should go without condensing because it failed the last time: for one question, or for five once it has failed twice or
 * more in a row. Every answered question since counts, also one that had nothing to condense. A summary made after a failure ends the row.
 */
export function skipsCondensing(messages: readonly MessageUsage[], summary: StoredSummary | null): boolean {
  const answered = messages.filter(m => m.usage !== null && m.seq > (summary?.atSeq ?? 0));
  const failures = answered.filter(m => m.usage!.condenseFailed === true).length;
  if (failures === 0) return false;
  const since = answered.length - 1 - answered.findLastIndex(m => m.usage!.condenseFailed === true);
  return since < (failures === 1 ? SKIPPED_AFTER_FAILURE : SKIPPED_AFTER_FAILURES);
}

/** `last` with the memory the summary leaves; in its own unit and limit, which may not be those of the model in use now. */
export function usageAfterCondensing(turns: readonly SeqTurn[], last: StoredUsage, summary: StoredSummary): StoredUsage {
  const { fixed, question, read } = last.parts;
  const ratio = last.unit === "token" ? usageRatio(last.total, fixed + last.parts.memory + question + read) : 1;
  // A question never sends more than the limit: what doesn't fit is left out or trimmed.
  const max = Math.max(0, Math.floor(last.limit / ratio - (fixed + question + read)));
  const sent = buildCondensedHistory(turns, { max, measure: s => measure(last.unit, s), summary }).messages;
  const memory = sent.reduce((n, m) => n + measure(last.unit, m.content ?? ""), 0);
  return {
    unit: last.unit,
    limit: last.limit,
    total: Math.round((fixed + memory + question + read) * ratio),
    reported: false,
    parts: { fixed, memory, question, read },
    modelId: last.modelId,
    summary: true,
  };
}

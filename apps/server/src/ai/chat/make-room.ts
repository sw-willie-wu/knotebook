import type { Db } from "../../db/index.js";
import { fetchErrorSummary } from "../../lib/fetch-error-summary.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";
import { UpstreamError, type ChatWireMessage } from "../upstream.js";
import { measure, type ChatBudget } from "./budget.js";
import { chatModelText, condenseHistory, WIDE_CHAR, type CondenseFailure, type CondenseOutcome } from "./condense.js";
import { buildCondensedHistory, condensableTurns, turnContent, type SeqTurn, type StoredSummary } from "./context.js";
import { ACTIVITY_REPEAT_MS, type ChatLoopInput } from "./loop.js";
import type { ChatMeter, LoopMessages } from "./meter.js";
import type { StoredUsage } from "./stored-usage.js";
import { saveSummaryInTx } from "./tx/summaries.js";

function failureFields({ reason, error }: CondenseFailure): object {
  // Neither error may be logged itself: the model server's can echo the request, and the database's holds the summary.
  if (reason === "upstream") return { reason, ...(error instanceof UpstreamError ? { status: error.status } : {}), ...fetchErrorSummary(error) };
  return { reason, ...(error === undefined ? {} : errorSummaryFields(error)) };
}

/**
 * Condenses the earlier conversation and stores the summary, within `timeoutMs`. The caller holds the conversation in `RunningChatQuestions`.
 * `turns` is the whole conversation without a question being asked. `usageOf` is for condensing by hand; without it the stored usage is cleared.
 * After "aborted" a summary may still have been stored.
 */
export async function condenseConversation(o: {
  db: Db;
  log: { warn(obj: object, msg: string): void };
  userId: string;
  conversationId: string;
  turns: readonly SeqTurn[];
  earlier: StoredSummary | null;
  budget: ChatBudget;
  upstream: ChatLoopInput["upstream"];
  maxBytes: number;
  /** Takes one request from the person's allowance. */
  charge(): boolean;
  signal: AbortSignal;
  timeoutMs: number;
  /** At most once in ACTIVITY_REPEAT_MS. */
  onActivity(): void;
  usageOf?(summary: StoredSummary): StoredUsage;
}): Promise<CondenseOutcome> {
  const { db, conversationId } = o;
  let toldAt = -Infinity;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new DOMException("Condensing took too long", "TimeoutError")), o.timeoutMs);
  const outcome = await condenseHistory({
    turns: o.turns,
    earlier: o.earlier,
    budget: o.budget,
    ask: chatModelText({ upstream: o.upstream, maxBytes: o.maxBytes, charge: o.charge }),
    save: async summary => {
      const usage = o.usageOf?.(summary) ?? null;
      await db.transaction(tx => saveSummaryInTx(tx, { conversationId, summary, usage }));
    },
    signal: AbortSignal.any([o.signal, timeout.signal]),
    onProgress: () => {
      if (performance.now() - toldAt < ACTIVITY_REPEAT_MS) return;
      toldAt = performance.now();
      o.onActivity();
    },
  }).finally(() => clearTimeout(timer));
  const failure = outcome.kind === "failed" ? outcome : outcome.kind === "ok" ? outcome.failure : undefined;
  if (failure !== undefined) o.log.warn({ userId: o.userId, conversationId, ...failureFields(failure) }, "AI chat conversation could not be condensed");
  return outcome;
}

// With less than this left, one page of a note might not fit.
const NEXT_READ_CHARS = 8_000;
// Condensing less than this frees too little to wait for, unless the conversation has reached `condenseAt`.
const WORTH_CONDENSING_CHARS = 2_000;
const KEEP_FREE_SHARE = 0.3;

export type ChatRoom = ReturnType<typeof createChatRoom>;

/**
 * Decides how much of the earlier conversation one question sends, and condenses it at most once. `turns` is the conversation without the question.
 * `skipCondensing`: leave messages out instead, because it failed lately, see `skipsCondensing`; a broken model would otherwise delay every question.
 */
export function createChatRoom(o: {
  budget: ChatBudget;
  turns: readonly SeqTurn[];
  summary: StoredSummary | null;
  skipCondensing: boolean;
  condense(signal: AbortSignal): Promise<CondenseOutcome>;
}) {
  const { budget, turns } = o;
  const size = (text: string): number => measure(budget.unit, text);
  let { summary } = o;
  let omittedThroughSeq: number | null = null;
  let result: "ok" | "partial" | "failed" | "skipped" | "aborted" | undefined;
  // What was cut once stays cut: the same question must not send more of the conversation later than it did first.
  let most = Infinity;

  const compose = (max: number, keepFree = 0): ChatWireMessage[] => {
    most = Math.min(most, max);
    const built = buildCondensedHistory(turns, { max: most, keepFree, measure: size, summary });
    omittedThroughSeq = built.omittedThroughSeq;
    return built.messages;
  };
  const isTight = (m: LoopMessages, meter: ChatMeter): boolean => {
    const predicted = meter.predicted(m);
    return predicted >= budget.condenseAt || budget.sendMax - predicted < meter.takes(NEXT_READ_CHARS);
  };
  const readingShare = (m: LoopMessages): number => (budget.unit === "char" ? Math.max(0, budget.readMin - m.toolChars) : budget.limit * KEEP_FREE_SHARE);

  /** True when the summary took in more of the conversation. */
  async function condenseOlder(full: boolean, signal: AbortSignal): Promise<boolean> {
    const older = condensableTurns(turns, summary);
    // Nothing to condense is not a failure, and doesn't use up the one try.
    if (older.length === 0 || result !== undefined) return false;
    if (!full && older.reduce((n, t) => n + size(turnContent(t)), 0) < size(WIDE_CHAR.repeat(WORTH_CONDENSING_CHARS))) return false;
    if (o.skipCondensing) {
      result = "skipped";
      return false;
    }
    const outcome = await o.condense(signal);
    result = outcome.kind === "ok" ? (outcome.done ? "ok" : "partial") : outcome.kind;
    if (outcome.kind !== "ok") return false;
    summary = outcome.summary;
    return true;
  }

  return {
    /** The history for the first request. `toolChars`: of the reference list `meter` was made with. */
    async first(meter: ChatMeter, toolChars: number, signal: AbortSignal): Promise<ChatWireMessage[]> {
      const at = (history: readonly ChatWireMessage[]): LoopMessages => ({ history, turn: [], toolChars });
      const max = meter.historyMax(at([]), 0);
      let history = compose(max);
      const tight = () => omittedThroughSeq !== null || isTight(at(history), meter);
      if (tight() && (await condenseOlder(omittedThroughSeq !== null || meter.predicted(at(history)) >= budget.condenseAt, signal))) history = compose(max);
      // With nothing older to leave out this is where the latest answer gets trimmed, so that a long one leaves room to read.
      if (tight() || condensableTurns(turns, summary).length === 0) history = compose(meter.historyMax(at([]), readingShare(at([]))));
      return history;
    },
    /** For `makeRoom` of the loop. */
    async next(m: LoopMessages, { meter, closing, signal }: { meter: ChatMeter; closing: boolean; signal: AbortSignal }): Promise<LoopMessages> {
      const predicted = meter.predicted(m);
      const over = predicted > budget.sendMax;
      // A closing request reads nothing more, so it only has to fit.
      if (closing ? !over : !isTight(m, meter)) return m;
      const condensed = !closing && (await condenseOlder(predicted >= budget.condenseAt, signal));
      if (!condensed && !over && condensableTurns(turns, summary).length === 0) return m;
      const max = meter.historyMax(m, 0);
      let history = compose(max);
      if (!closing && (omittedThroughSeq !== null || isTight({ ...m, history }, meter))) history = compose(max, readingShare(m));
      return { ...m, history };
    },
    /** What the stored usage says of the conversation that was sent. */
    usage: (): Pick<StoredUsage, "summary" | "omittedThroughSeq" | "condenseFailed"> => ({
      ...(summary === null ? {} : { summary: true as const }),
      ...(omittedThroughSeq === null ? {} : { omittedThroughSeq }),
      ...(result === "failed" ? { condenseFailed: true as const } : {}),
    }),
    /** How condensing went, for the log; undefined when it wasn't needed. */
    condensed: () => result,
  };
}

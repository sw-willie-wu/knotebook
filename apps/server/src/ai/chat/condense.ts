import { eq } from "drizzle-orm";
import type { DbOrTx } from "../../db/tx.js";
import { aiConversationSummaries } from "../../db/schema.js";
import { truncateCodeUnits } from "../../mcp/limits.js";
import { buildChatRequestBody, streamChatStep } from "../upstream.js";
import { measure, type ChatBudget, type UsageUnit } from "./budget.js";
import { CONDENSE_SYSTEM } from "./condense-strings.js";
import { condensableTurns, endOf, exchangesOf, turnContent, type SeqTurn, type StoredSummary } from "./context.js";
import type { ChatLoopInput } from "./loop.js";
import { storable } from "./record.js";
import { readStoredUsage, type StoredUsage } from "./stored-usage.js";

/** Also in ai_conversation_summaries_text_chk. */
export const SUMMARY_TEXT_MAX = 8_000;
const BATCHES_MAX = 3;
const INPUT_SHARE = 0.6;
// Nothing is stored until a batch ends, so with a large context a slow server could use up the caller's time limit on the first one, every time.
const INPUT_MAX: Record<UsageUnit, number> = { token: 48_000, char: 50_000 };
// Made from its code point because a test refuses CJK characters in string literals.
export const WIDE_CHAR = String.fromCodePoint(0x5b57);
// Only to choose where to start when not everything fits: a longer summary leaves some messages for the next time.
const EXPECTED_SUMMARY = WIDE_CHAR.repeat(2_000);
const INPUT_MIN = 1_000;
// Of a request's room, at most this much repeats what the user said before, so that the new messages keep most of it.
const EARLIER_WORDS_SHARE = 0.25;
// When not all of that fits, so that one pasted text doesn't push out everything else the user said.
const EARLIER_MESSAGE_SHARE = 1 / 8;
// The length CONDENSE_SYSTEM asks for. The headings alone can make the summary of a short conversation longer than what it stands for.
const SHORT_SUMMARY = 1_500;

/** One request without tools. Null when the person's request allowance is used up. */
export type ModelText = (o: { system: string; user: string; signal: AbortSignal; onActivity(): void }) => Promise<string | null>;

export type CondenseFailure = { reason: "upstream" | "empty" | "not_smaller" | "timeout" | "rate" | "storage"; error?: unknown };
export type CondenseOutcome =
  /** At least one batch was saved. `done`: nothing is left to condense. `failure`: what ended it before that. */
  | { kind: "ok"; summary: StoredSummary; done: boolean; failure?: CondenseFailure }
  | ({ kind: "failed" } & CondenseFailure)
  | { kind: "aborted" };

export function chatModelText(o: { upstream: Pick<ChatLoopInput["upstream"], "baseUrl" | "apiKey" | "model">; maxBytes: number; charge(): boolean }): ModelText {
  return async ({ system, user, signal, onActivity }) => {
    if (!o.charge()) return null;
    const body = buildChatRequestBody({ model: o.upstream.model, messages: [{ role: "system", content: system }, { role: "user", content: user }] });
    const out = await streamChatStep({ baseUrl: o.upstream.baseUrl, apiKey: o.upstream.apiKey, body, step: 1, signal, maxBytes: o.maxBytes, onText: () => {}, onToolCall: () => {}, onActivity });
    // A summary without its end would lose what it was about to keep.
    if (out.finishReason === "length" || out.finishReason === "content_filter") throw new Error(`summary cut off: ${out.finishReason}`);
    return out.calls.length > 0 ? "" : out.text;
  };
}

interface InputTurn { role: "user" | "assistant"; text: string; cut?: true }
interface Exchange { fromSeq: number; throughSeq: number; turns: InputTurn[]; size: number }

type EarlierMessage = Omit<InputTurn, "role">;

const inputOf = (earlierSummary: string | null, earlierUserMessages: readonly EarlierMessage[], turns: readonly InputTurn[]): string => JSON.stringify({ earlierSummary, earlierUserMessages, turns });
const turnSize = (unit: UsageUnit, turn: InputTurn | EarlierMessage): number => measure(unit, `${JSON.stringify(turn)},`);
const sizeOf = (unit: UsageUnit, turns: ReadonlyArray<InputTurn | EarlierMessage>): number => turns.reduce((n, t) => n + turnSize(unit, t), 0);

/** The newest ones that fit: they hold the decisions that count now, and what the oldest said has been through the most summaries already. */
function earlierWords(said: readonly string[], max: number, unit: UsageUnit): EarlierMessage[] {
  const all = said.map((text): EarlierMessage => ({ text }));
  if (sizeOf(unit, all) <= max) return all;
  const most = Math.floor(max * EARLIER_MESSAGE_SHARE);
  const kept: EarlierMessage[] = [];
  let left = max;
  for (const message of all.toReversed()) {
    const short: EarlierMessage = turnSize(unit, message) <= most ? message : { text: endOf(message.text, most, text => turnSize(unit, { text, cut: true })), cut: true };
    left -= turnSize(unit, short);
    if (left < 0 || short.text === "") break;
    kept.unshift(short);
  }
  return kept;
}

/** What goes beside the turns of one request of at most `max`, and what they can take. `said`: the user's messages that `earlierSummary` covers. */
function inputRoom(budget: ChatBudget, earlierSummary: string | null, said: readonly string[], max: number): { earlierUserMessages: EarlierMessage[]; room: number } {
  const room = Math.min(Math.floor(budget.limit * INPUT_SHARE), max) - measure(budget.unit, CONDENSE_SYSTEM) - measure(budget.unit, inputOf(earlierSummary, [], []));
  const earlierUserMessages = earlierWords(said, Math.max(0, Math.min(Math.floor(room * EARLIER_WORDS_SHARE), room - INPUT_MIN)), budget.unit);
  return { earlierUserMessages, room: Math.max(room - sizeOf(budget.unit, earlierUserMessages), INPUT_MIN) };
}

const userTexts = (turns: ReadonlyArray<{ role: string; text: string }>): string[] => turns.flatMap(t => (t.role === "user" && t.text !== "" ? [t.text] : []));

/**
 * The first exchange of the newest ones that all batches together could hold by the model's context alone. What INPUT_MAX keeps from fitting
 * isn't skipped: it stays in the conversation word for word until the next time.
 */
function firstThatFits(exchanges: readonly Exchange[], budget: ChatBudget): number {
  // As if a later batch came with all the user's messages: which ones it will be isn't known before the start is.
  const later = inputRoom(budget, EXPECTED_SUMMARY, userTexts(exchanges.flatMap(e => e.turns)), Infinity).room;
  let i = exchanges.length - 1;
  for (const room of [...Array<number>(BATCHES_MAX - 1).fill(later), inputRoom(budget, null, [], Infinity).room]) {
    for (let used = 0; i >= 0 && (used === 0 || used + exchanges[i]!.size <= room); i--) used += exchanges[i]!.size;
  }
  return i + 1;
}

/** For an exchange too long for a request of its own. What the shorter message leaves of its share goes to the longer one. */
function cutToFit(turns: readonly InputTurn[], room: number, unit: UsageUnit): InputTurn[] {
  const out = [...turns];
  let left = room;
  const shortestFirst = turns.map((turn, at) => ({ at, turn, size: turnSize(unit, turn) })).sort((a, b) => a.size - b.size);
  shortestFirst.forEach(({ at, turn, size }, i) => {
    const share = Math.floor(left / (shortestFirst.length - i));
    if (size > share) out[at] = { role: turn.role, text: endOf(turn.text, share, text => turnSize(unit, { role: turn.role, text, cut: true })), cut: true };
    left -= turnSize(unit, out[at]!);
  });
  return out;
}

function withinTextMax(text: string): string {
  if (text.length <= SUMMARY_TEXT_MAX) return text;
  const line = text.lastIndexOf("\n", SUMMARY_TEXT_MAX);
  return line >= SUMMARY_TEXT_MAX / 2 ? text.slice(0, line).trimEnd() : truncateCodeUnits(text, SUMMARY_TEXT_MAX).text;
}

/**
 * Condenses what `condensableTurns` returns for `turns`, oldest first. `turns` is the whole conversation without the question being asked.
 * `save` runs after each batch, so what ends a later one leaves the earlier ones stored, with no message missing between the summary and the rest.
 * An abort counts as "timeout" when its reason is named "TimeoutError". `onProgress` is called for every piece the model sends.
 */
export async function condenseHistory(o: {
  turns: readonly SeqTurn[];
  earlier: StoredSummary | null;
  budget: ChatBudget;
  ask: ModelText;
  save(s: StoredSummary): Promise<void>;
  signal: AbortSignal;
  onProgress(): void;
}): Promise<CondenseOutcome> {
  const { unit } = o.budget;
  const exchanges = exchangesOf(condensableTurns(o.turns, o.earlier)).map((group): Exchange => {
    const turns = group.map((t): InputTurn => ({ role: t.role, text: turnContent(t) })).filter(t => t.text !== "");
    return { fromSeq: group[0]!.seq, throughSeq: group.at(-1)!.seq, turns, size: sizeOf(unit, turns) };
  });
  if (exchanges.length === 0) return o.earlier === null ? { kind: "failed", reason: "empty" } : { kind: "ok", summary: o.earlier, done: true };

  let saved: StoredSummary | null = null;
  const failed = (failure: CondenseFailure): CondenseOutcome => (saved === null ? { kind: "failed", ...failure } : { kind: "ok", summary: saved, done: false, failure });
  const stopped = (): CondenseOutcome => ((o.signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError" ? failed({ reason: "timeout" }) : { kind: "aborted" });

  // With an earlier summary nothing may be skipped: the gap would be in the middle.
  let next = o.earlier === null ? firstThatFits(exchanges, o.budget) : 0;
  const fromSeq = o.earlier?.fromSeq ?? exchanges[next]!.fromSeq;
  for (let batch = 0; batch < BATCHES_MAX && next < exchanges.length; batch++) {
    if (o.signal.aborted) return stopped();
    const stored: StoredSummary | null = saved ?? o.earlier;
    const before = stored?.text ?? null;
    // Not what was skipped before `fromSeq`: the page says that the summary doesn't have it.
    const said = stored === null ? [] : userTexts(o.turns.filter(t => t.seq >= fromSeq && t.seq <= stored.throughSeq));
    const { earlierUserMessages, room } = inputRoom(o.budget, before, said, INPUT_MAX[unit]);
    const first = exchanges[next]!;
    let turns = first.size > room ? cutToFit(first.turns, room, unit) : first.turns;
    let used = first.size;
    let last = first;
    for (next += 1; next < exchanges.length && used + exchanges[next]!.size <= room; next++) {
      last = exchanges[next]!;
      turns = [...turns, ...last.turns];
      used += last.size;
    }

    o.onProgress();
    let answer: string | null;
    try {
      answer = await o.ask({ system: CONDENSE_SYSTEM, user: inputOf(before, earlierUserMessages, turns), signal: o.signal, onActivity: o.onProgress });
    } catch (error) {
      return o.signal.aborted ? stopped() : failed({ reason: "upstream", error });
    }
    if (o.signal.aborted) return stopped();
    if (answer === null) return failed({ reason: "rate" });
    const text = storable(answer).trim();
    // Two sections can't be one line: that is a refusal or a remark, and saving it would lose the conversation.
    if (text.split("\n").filter(line => line.trim() !== "").length < 2) return failed({ reason: "empty" });
    // Before it is cut to length: the messages repeated back would otherwise pass once cut.
    // `earlierUserMessages` don't count: the summary doesn't take their place in the conversation, so being shorter than with them frees nothing.
    if (text.length > SHORT_SUMMARY && measure(unit, text) >= [before ?? "", ...turns.map(t => t.text)].reduce((n, s) => n + measure(unit, s), 0)) return failed({ reason: "not_smaller" });
    const summary: StoredSummary = { fromSeq, throughSeq: last.throughSeq, text: withinTextMax(text), atSeq: o.turns.at(-1)!.seq };
    try {
      await o.save(summary);
    } catch (error) {
      return failed({ reason: "storage", error });
    }
    saved = summary;
  }
  return { kind: "ok", summary: saved!, done: next >= exchanges.length };
}

export async function loadSummary(db: DbOrTx, conversationId: string): Promise<(StoredSummary & { usage: StoredUsage | null }) | null> {
  const t = aiConversationSummaries;
  const [row] = await db.select({ fromSeq: t.fromSeq, throughSeq: t.throughSeq, text: t.text, atSeq: t.atSeq, usage: t.usage }).from(t).where(eq(t.conversationId, conversationId));
  return row === undefined ? null : { ...row, usage: readStoredUsage(row.usage) };
}

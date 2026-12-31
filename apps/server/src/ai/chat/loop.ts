import { SITE_LIMITS, type ChatActivityState, type ChatEndCode, type ChatFailedReason, type ChatMessageStatus, type ChatReadCut, type ChatToolDisplay, type SearchGroupKind } from "@knotebook/shared";
import type { PlannedNoteEdits } from "../edits/types.js";
import { buildChatRequestBody, streamChatStep, UpstreamError, UpstreamResponseTooLargeError, type ChatStepCall, type ChatStepResult, type ChatToolDef, type ChatWireMessage } from "../upstream.js";
import type { ChatBudget } from "./budget.js";
import type { FileRead } from "./file-reads.js";
import { createChatMeter, type ChatMeter, type LoopMessages } from "./meter.js";
import type { StoredUsage } from "./stored-usage.js";
import { BUDGET_EXHAUSTED_MESSAGE, closingAfterCut, closingAfterUnfinished, CLOSING_MESSAGE, HELD_BACK_MESSAGE, INVALID_JSON_MESSAGE, refusalContent, unknownToolMessage } from "./strings.js";
import { createUnfinishedReads, type AskedParts } from "./unfinished-reads.js";

export interface ChatLoopLimits {
  maxSteps: number;
  timeoutMs: number;
  idleMs: number;
  stepTextChars: number;
  maxToolCalls: number;
  responseBytes: number;
}
/** `calls` includes the call being run; Infinity for one that isn't counted. `timeUp`: whether the question's time for reading has run out. `stepChars`: how much text the calls of this step may still bring back; without it, any. `waited`: told of the time spent waiting for the person's next window of reads. */
export interface ChatToolBudget {
  chars: number;
  calls: number;
  timeUp?(): boolean;
  stepChars?: number;
  waited?(ms: number): void;
}
/** `held_back`: not read, because the step has brought back enough; the model can ask again. `cut`: the result leaves out what was asked for, and the question can't read it any more. `fileId`: the upload or library item an attachment or file display names; the display itself has only the name. `fileRead`: what the result holds of it. `asked`: the parts of a note or file it was asked for. */
export type ChatToolOutcome =
  | { kind: "ok"; content: string; display: ChatToolDisplay; fileId?: string; fileRead?: FileRead; sourceNoteId?: string; asked?: AskedParts; calls?: number; cut?: ChatReadCut }
  | { kind: "refused"; content: string; display: ChatToolDisplay; fileId?: string; calls?: number }
  | { kind: "budget_exhausted"; cut?: ChatReadCut }
  | { kind: "held_back"; asked?: AskedParts };
export interface ChatToolExecutor {
  has(name: string): boolean;
  run(name: string, args: unknown, budget: ChatToolBudget, signal: AbortSignal): Promise<ChatToolOutcome>;
}
export type ChatLoopEvent = { type: "delta"; step: number; text: string } | { type: "tool"; step: number; display: ChatToolDisplay; fileId?: string; fileRead?: FileRead } | { type: "activity"; state: ChatActivityState };
export interface ProposedNote { title: string; content: string; group: string | null; leftOut: number }
/** What an accepted call leaves for the route to carry out. */
export type ChatEnding = { kind: "note"; note: ProposedNote } | { kind: "edits"; notes: PlannedNoteEdits[] };
/** A tool whose accepted call ends the question. It isn't a read and takes none of the calls, but what a refusal sends back counts toward the characters. */
export interface ChatEndingTool {
  def: ChatToolDef;
  /** `remainingChars`: how much the question can still send to the model, never negative. A refusal's first words may go over it; text from notes must not. */
  prepare(args: unknown, signal: AbortSignal, remainingChars: number): Promise<{ kind: "ok"; ending: ChatEnding } | { kind: "refused"; content: string }>;
}
export interface ChatLoopInput {
  upstream: { baseUrl: string; apiKey?: string; model: string; hasStoredKey: boolean };
  system: string;
  history: readonly ChatWireMessage[];
  user: string;
  preloadedToolChars: number;
  tools: readonly ChatToolDef[];
  /** Can still be called when no more reads are allowed, unlike `tools`. */
  endingTools?: readonly ChatEndingTool[];
  executor: ChatToolExecutor;
  limits: ChatLoopLimits;
  budget: ChatBudget;
  /** See ChatMeterOpts. */
  ratio: number;
  /** `ai_models.id` */
  modelId: string;
  /** Whether each model's server takes `stream_options`, and this model's key among them. */
  streamOptions: { taken: Map<string, boolean>; key: string };
  /**
   * Called before every request but the first; the messages it returns are sent from then on. What it changes must be new objects: the meter
   * keeps the size of those it has seen. `closing`: no more reads follow the request. The time limit waits
   * while it runs; `signal` is the loop's own, so a stop still reaches it.
   */
  makeRoom?(m: LoopMessages, o: { meter: ChatMeter; closing: boolean; signal: AbortSignal }): Promise<LoopMessages>;
  signal: AbortSignal;
  /** Sent instead of CLOSING_MESSAGE when the model may call no tool any more, or only `endingTools`. */
  closingMessage?: string;
  /** Sent instead of `closingMessage` when the model went on reading although only `endingTools` could be called; not longer than it. */
  answerOnlyMessage?: string;
  /** The kinds this question's searches have left not fully searched so far. */
  unfinishedSearches?(): readonly SearchGroupKind[];
  chargeStep(): boolean;
  emit(e: ChatLoopEvent): void;
}
/** `upstreamFailure.error` is the raw error: a fetch error can carry user:pass@ from the base URL, and an UpstreamError's upstreamBody can echo the request, which holds note text. Log only fetchErrorSummary(error), safeTarget, the status and bodyLength, never the error or its body. */
export interface ChatLoopResult {
  status: ChatMessageStatus;
  code?: ChatEndCode;
  answer: string;
  sourceNoteIds: string[];
  steps: number;
  toolCalls: number;
  toolCounts: Record<string, number>;
  toolChars: number;
  /** Of the last request sent; null when none was. */
  usage: StoredUsage | null;
  /** Only with status `complete`; `answer` is then the text before the call and can be empty. */
  ending?: ChatEnding;
  upstreamFailure?: { requestChars: number; status?: number; bodyLength?: number; error: unknown };
  /** Log only through errorSummaryFields (lib/redact-db-error.ts): an error's message can carry query parameters. */
  internalError?: unknown;
}

/** How often the same activity is told again while the model sends no answer text. */
export const ACTIVITY_REPEAT_MS = 3_000;
/** The rest of the time is for the answer, which is lost when it hasn't started by the end. */
const READING_TIME_SHARE = 1 / 2;
/** What the reads of a step may take in any case: a slow model's step can itself use up the time for reading, and reading what it asked for takes far less than another step. */
const STEP_READING_SHARE = 1 / 20;
/** With a model whose context size is given, these are bounded by what still fits, not by the number of reads. */
const TEXT_READS: ReadonlySet<string> = new Set(["read_note_section", "read_note_attachment"]);
/**
 * What the calls of one step may bring back with a model whose context size is given. The model service works through all of it before its first word, and
 * a request that stays silent past the idle limit is ended.
 */
export const STEP_READ_CHARS = 50_000;
/** Also in ai_messages_sources_chk. */
export const SOURCES_MAX = SITE_LIMITS.aiChatMaxToolCalls.max;

export function closingStepMessages(messages: readonly ChatWireMessage[], text = CLOSING_MESSAGE): ChatWireMessage[] {
  return [...messages, { role: "user", content: text }];
}

export function assistantToolCallMessage(r: ChatStepResult): ChatWireMessage {
  return {
    role: "assistant",
    content: null,
    ...(r.reasoning ? { [r.reasoning.field]: r.reasoning.text } : {}),
    tool_calls: r.calls.map(call => ({ id: call.id, type: "function" as const, function: { name: call.name, arguments: call.argsText } })),
  };
}

const failed = (reason: ChatFailedReason): ChatToolDisplay => ({ kind: "failed", reason });

function parseArguments(call: ChatStepCall): { value: unknown } | null {
  try {
    return { value: JSON.parse(call.argsText) as unknown };
  } catch {
    return null;
  }
}

/** `display` null: nothing was read or refused for good, so nothing is shown. */
type CallResult = { content: string; chars: number; sourceNoteId?: string; display: ChatToolDisplay | null; fileId?: string; fileRead?: FileRead; asked?: AskedParts; cut?: ChatReadCut };

export async function runChatLoop(input: ChatLoopInput): Promise<ChatLoopResult> {
  const { limits } = input;
  // Stored settings can disagree after a range change; the smaller one wins.
  const idleMs = Math.min(limits.idleMs, limits.timeoutMs);
  const abort = new AbortController();
  let stopCode: ChatEndCode | null = null;
  const stop = (code: ChatEndCode): void => {
    if (stopCode === null) stopCode = code;
    abort.abort();
  };
  const onClient = (): void => stop("aborted");
  if (input.signal.aborted) onClient();
  else input.signal.addEventListener("abort", onClient, { once: true });
  let timeLeft = limits.timeoutMs;
  let deadline: NodeJS.Timeout | undefined;
  let countingFrom = 0;
  const countTime = (): void => {
    countingFrom = performance.now();
    deadline = setTimeout(() => stop("time_limit"), timeLeft);
  };
  const pauseTime = (): void => {
    clearTimeout(deadline);
    timeLeft = Math.max(0, timeLeft - (performance.now() - countingFrom));
  };
  // Only while the time is counted.
  const readingTimeUp = (ahead = 0): boolean => limits.timeoutMs - timeLeft + (performance.now() - countingFrom) + ahead >= limits.timeoutMs * READING_TIME_SHARE;
  countTime();
  let idle: NodeJS.Timeout | undefined;
  const kick = (): void => {
    clearTimeout(idle);
    idle = setTimeout(() => stop("idle_timeout"), idleMs);
  };

  let { history } = input;
  let turn: ChatWireMessage[] = [];
  const sources: string[] = [];
  const toolCounts: Record<string, number> = {};
  // The executor knows every chat tool; a name this question wasn't offered (for example the attachment tool without an extractor) must still be refused.
  const offered = new Set(input.tools.map(t => t.name));
  const endingTools = new Map((input.endingTools ?? []).map(t => [t.def.name, t]));
  const endingDefs = [...endingTools.values()].map(t => t.def);
  // The same in every request, the closing one included: services put the tools before the messages, so without one of them nothing they kept of the earlier requests can be used again.
  const allTools = [...input.tools, ...endingDefs];
  const closingText = input.closingMessage ?? CLOSING_MESSAGE;
  const meter = createChatMeter({
    budget: input.budget,
    ratio: input.ratio,
    fixed: { system: input.system, tools: input.tools, endingTools: endingDefs, closingMessage: closingText },
    user: input.user,
    preloadedToolChars: input.preloadedToolChars,
  });
  let toolChars = input.preloadedToolChars;
  let readCut: ChatReadCut | undefined;
  const unfinished = createUnfinishedReads();
  const current = (): LoopMessages => ({ history, turn, toolChars });
  let calls = 0;
  let counted = 0;
  let steps = 0;
  let closingAfter: "budget" | "empty" | "time" | null = null;
  let resendUsed = false;
  let answerOnly = false;
  let textRead = false;
  let stepFrom = 0;
  let stepWaited = 0;
  let stepText = "";
  let stepSawCall = false;
  let drafting = false;
  let streamed = 0;
  let requestChars = 0;
  let inStep = false;
  // Deltas are sent from inside the model request, so a throw there would otherwise be taken for an upstream failure.
  let emitFailed = false;
  const emit = (e: ChatLoopEvent): void => {
    try {
      input.emit(e);
    } catch (err) {
      emitFailed = true;
      throw err;
    }
  };
  let shown: ChatActivityState | "writing" = "waiting";
  let shownAt = 0;
  const activity = (state: ChatActivityState): void => {
    if (stopCode !== null) return;
    shown = state;
    shownAt = performance.now();
    emit({ type: "activity", state });
  };
  const noText = (working: boolean): void => {
    // Chunks that hold nothing come between texts and at the end of a step, so they never change what is shown while the model is at work.
    const state = drafting ? "drafting" : "thinking";
    if ((working && shown !== state) || performance.now() - shownAt >= ACTIVITY_REPEAT_MS) activity(state);
  };
  const usage = (): StoredUsage | null => {
    const last = meter.last();
    return last === null ? null : { unit: input.budget.unit, limit: input.budget.limit, ...last, modelId: input.modelId, ...(readCut === undefined ? {} : { readCut }) };
  };
  const done = (status: ChatMessageStatus, code: ChatEndCode | undefined, answer: string, extra: Partial<ChatLoopResult> = {}): ChatLoopResult => ({
    status,
    ...(code ? { code } : {}),
    answer,
    sourceNoteIds: sources,
    steps,
    toolCalls: calls,
    toolCounts,
    toolChars,
    usage: usage(),
    ...extra,
  });

  try {
    while (stopCode === null) {
      // Another step is taken to last as long as this one did. Waiting for the next window of reads isn't: one wait seldom follows another.
      const nextStepMs = textRead ? performance.now() - stepFrom - stepWaited : 0;
      steps += 1;
      if (steps > 1 && !input.chargeStep()) return done("error", "too_many_requests", "");
      const lastStep = steps >= limits.maxSteps;
      if (lastStep) {
        // Known to be unread, so a model that had all it wanted by now isn't reported as cut short.
        if (unfinished.any()) readCut ??= "calls";
      } else if (closingAfter === null && steps > 1 && readingTimeUp(nextStepMs)) {
        closingAfter = "time";
        if (Object.keys(toolCounts).some(name => name !== "unknown")) readCut ??= "time";
      }
      const closing = closingAfter !== null || lastStep;
      const askFor = answerOnly ? (input.answerOnlyMessage ?? CLOSING_MESSAGE) : closingText;
      const closingWith = closingAfterUnfinished(readCut === undefined || offered.size === 0 ? askFor : closingAfterCut(askFor, readCut), input.unfinishedSearches?.() ?? []);
      const afterEmpty = closingAfter === "empty";
      stepText = "";
      stepSawCall = false;
      drafting = false;
      streamed = 0;
      const stepNo = steps;
      if (steps > 1 && input.makeRoom !== undefined) {
        pauseTime();
        const made = await input.makeRoom(current(), { meter, closing, signal: abort.signal });
        countTime();
        if (stopCode !== null) break;
        ({ history, toolChars } = made);
        turn = [...made.turn];
      }
      const messages: ChatWireMessage[] = [{ role: "system", content: input.system }, ...history, { role: "user", content: input.user }, ...turn];
      activity("waiting");
      stepFrom = performance.now();
      stepWaited = 0;
      kick();
      meter.sending(current(), closing ? closingWith : null);
      inStep = true;
      // With an ending tool, which may still be called, only the refusal below holds back the others, until the model has called one of them.
      const noCalls = closing && allTools.length > 0 && (endingDefs.length === 0 || answerOnly);
      const ask = (includeUsage: boolean, withoutTools = false): Promise<ChatStepResult> => {
        const body = buildChatRequestBody({
          model: input.upstream.model,
          messages: closing ? closingStepMessages(messages, closingWith) : messages,
          tools: withoutTools ? [] : allTools,
          noCalls,
          includeUsage,
        });
        requestChars = body.length;
        return streamChatStep({
          baseUrl: input.upstream.baseUrl,
          apiKey: input.upstream.apiKey,
          body,
          step: stepNo,
          signal: abort.signal,
          maxBytes: limits.responseBytes,
          onActivity: kick,
          onNoText: noText,
          onToolCall: name => {
            stepSawCall = true;
            if (name !== null && endingTools.has(name)) drafting = true;
          },
          onText: t => {
            const room = limits.stepTextChars - stepText.length;
            if (t.length > room) {
              stepText += t.slice(0, room);
              stop("answer_limit");
              return;
            }
            stepText += t;
            // While the step has only whitespace it may still turn out to be an empty step, which sends no text.
            if (streamed === 0 && t.trim() === "") return noText(false);
            shown = "writing";
            shownAt = performance.now();
            emit({ type: "delta", step: stepNo, text: stepText.slice(streamed) });
            streamed = stepText.length;
          },
        });
      };
      const out = await (noCalls ? askWithoutCalls(ask, closingWith) : askForUsage(ask));
      inStep = false;
      meter.reported(out.promptTokens);
      clearTimeout(idle);
      if (stopCode !== null) break;

      if (out.calls.length === 0) {
        if (out.finishReason === "length") return done("stopped", "upstream_length", out.text);
        if (out.text.trim() === "") {
          if (closing) return done("error", "empty_answer", "");
          // Not echoed: an assistant message with content null and no tool_calls isn't valid in the chat completions format.
          // Models sometimes return one empty step and then carry on when asked the same request again; the request is rebuilt from unchanged messages, so it is the same bytes.
          if (!resendUsed && steps + 1 < limits.maxSteps && counted < limits.maxToolCalls) {
            resendUsed = true;
            continue;
          }
          closingAfter = "empty";
          continue;
        }
        return done("complete", undefined, out.text);
      }
      if (lastStep && out.calls.some(call => offered.has(call.name))) readCut ??= "calls";
      if (closing && !out.calls.some(call => endingTools.has(call.name))) {
        if (noCalls || endingDefs.length === 0) return afterEmpty ? done("error", "empty_answer", "") : done("stopped", "step_limit", out.text);
        // One request more, also past the last step: ending here would leave the question without an answer.
        answerOnly = true;
        closingAfter ??= "budget";
        turn.push(assistantToolCallMessage(out), ...out.calls.map(call => ({ role: "tool" as const, tool_call_id: call.id, content: refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE[readCut ?? "calls"]) })));
        continue;
      }

      turn.push(assistantToolCallMessage(out));
      let exhausted: ChatReadCut | undefined;
      const readsFrom = performance.now();
      const stopReading = (): boolean => readingTimeUp() && performance.now() - readsFrom >= limits.timeoutMs * STEP_READING_SHARE;
      let brought = 0;
      unfinished.nextStep();
      for (const [i, call] of out.calls.entries()) {
        if (stopCode !== null) break;
        const ender = endingTools.get(call.name);
        if (ender !== undefined) {
          const args = parseArguments(call);
          // Sent back to the model, a call the service cut off would only be cut off again.
          if (args === null && out.finishReason === "length") return done("stopped", "upstream_length", out.text);
          let content = refusalContent("invalid_arguments", INVALID_JSON_MESSAGE);
          if (args !== null) {
            activity("preparing");
            const prepared = await ender.prepare(args.value, abort.signal, meter.readable(current(), out.calls.length - i));
            if (stopCode !== null) break;
            if (prepared.kind === "ok") return done("complete", undefined, out.text.trim() === "" ? "" : out.text, { ending: prepared.ending });
            content = prepared.content;
            toolChars += content.length;
          }
          turn.push({ role: "tool", tool_call_id: call.id, content });
          continue;
        }
        if (closing) {
          // Not run, but answered: a request in which a call has no result is refused by model services.
          turn.push({ role: "tool", tool_call_id: call.id, content: refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE[readCut ?? "calls"]) });
          continue;
        }
        if (stopReading()) exhausted ??= "time";
        const r = await runOne(call, exhausted, out.calls.length - i, stopReading, STEP_READ_CHARS - brought);
        // A result that arrives after a stop is dropped: not sent, not counted, not a source.
        if (stopCode !== null) break;
        if ("exhausted" in r) {
          exhausted = r.exhausted;
          readCut ??= r.exhausted;
          emit({ type: "tool", step: stepNo, display: failed("budget_exhausted") });
          turn.push({ role: "tool", tool_call_id: call.id, content: refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE[r.exhausted]) });
          continue;
        }
        toolChars += r.chars;
        brought += r.chars;
        readCut ??= r.cut;
        if (r.asked !== undefined) unfinished.add(r.asked);
        if (r.display === null) {
          turn.push({ role: "tool", tool_call_id: call.id, content: r.content });
          continue;
        }
        if (r.sourceNoteId !== undefined && sources.length < SOURCES_MAX && !sources.includes(r.sourceNoteId)) sources.push(r.sourceNoteId);
        emit({ type: "tool", step: stepNo, display: r.display, ...(r.fileId !== undefined ? { fileId: r.fileId } : {}), ...(r.fileRead !== undefined ? { fileRead: r.fileRead } : {}) });
        turn.push({ role: "tool", tool_call_id: call.id, content: r.content });
      }
      if (stopCode === null && steps >= limits.maxSteps) return done("stopped", "step_limit", out.text);
      if (exhausted !== undefined) closingAfter = "budget";
    }
  } catch (err) {
    if (stopCode === null) {
      // Only the model request is upstream; anything else that throws (the executor, a closed client) is ours.
      if (emitFailed || !inStep) return done("error", "internal", "", { internalError: err });
      // The reader refuses the read that went over before handing on its lines, so only text within the cap was streamed.
      // Once a tool call has started, the text before it was a preamble, not an answer cut short.
      if (err instanceof UpstreamResponseTooLargeError && !stepSawCall && stepText.trim() !== "") return done("stopped", "upstream_length", stepText);
      const status = err instanceof UpstreamError ? err.status : undefined;
      const code: ChatEndCode = (status === 401 || status === 403) && !input.upstream.hasStoredKey ? "provider_unavailable" : "upstream_error";
      return done("error", code, "", {
        upstreamFailure: { requestChars, status, bodyLength: err instanceof UpstreamError ? (err.upstreamBody ?? "").length : undefined, error: err },
      });
    }
  } finally {
    clearTimeout(deadline);
    clearTimeout(idle);
    input.signal.removeEventListener("abort", onClient);
  }
  const code = stopCode as ChatEndCode;
  if (code === "answer_limit") return done("stopped", code, stepText);
  // A step that had started calling tools has no answer text worth keeping.
  return done("stopped", code, stepSawCall || stepText.trim() === "" ? "" : stepText);

  /** Asks without `stream_options` when the server refuses it. Remembered only once the same request has worked without it, and never of a server that has taken it before: some answer 400 now and then for a tool call their model got wrong. */
  async function askForUsage(ask: (includeUsage: boolean) => Promise<ChatStepResult>): Promise<ChatStepResult> {
    const { taken, key } = input.streamOptions;
    if (input.budget.unit === "char" || taken.get(key) === false) return ask(false);
    try {
      const out = await ask(true);
      taken.set(key, true);
      return out;
    } catch (err) {
      if (stopCode !== null || !(err instanceof UpstreamError) || (err.status !== 400 && err.status !== 422)) throw err;
      kick();
      const out = await ask(false);
      if (!taken.has(key)) taken.set(key, false);
      return out;
    }
  }

  /** Asks with `tool_choice`, and once more without any tools when the server refuses that. The refusal is the whole response, so no text has been shown by then. */
  async function askWithoutCalls(ask: (includeUsage: boolean, withoutTools?: boolean) => Promise<ChatStepResult>, closingWith: string): Promise<ChatStepResult> {
    try {
      return await ask(input.budget.unit === "token" && input.streamOptions.taken.get(input.streamOptions.key) !== false);
    } catch (err) {
      if (stopCode !== null || !(err instanceof UpstreamError) || (err.status !== 400 && err.status !== 422)) throw err;
      kick();
      meter.sending(current(), closingWith, false);
      return askForUsage(includeUsage => ask(includeUsage, true));
    }
  }

  async function runOne(call: ChatStepCall, exhausted: ChatReadCut | undefined, callsLeft: number, timeUp: () => boolean, stepChars: number): Promise<CallResult | { exhausted: ChatReadCut }> {
    calls += 1;
    const known = offered.has(call.name) && input.executor.has(call.name);
    const free = known && input.budget.unit === "token" && TEXT_READS.has(call.name);
    if (!free) counted += 1;
    const key = known ? call.name : "unknown";
    toolCounts[key] = (toolCounts[key] ?? 0) + 1;
    const refused = (reason: ChatFailedReason, message: string): CallResult => ({ content: refusalContent(reason, message), chars: 0, display: failed(reason) });
    if (exhausted !== undefined) return { exhausted };
    if (!free && counted > limits.maxToolCalls) return { exhausted: "calls" };
    if (!known) return refused("unknown_tool", unknownToolMessage(call.name));
    const args = parseArguments(call);
    if (args === null) return refused("invalid_arguments", INVALID_JSON_MESSAGE);
    const remaining = meter.readable(current(), callsLeft);
    // Stops a step full of reads that fail, which bring no text and so would never be found not to fit.
    if (free && remaining === 0) return { exhausted: "room" };
    if (shown !== "reading") activity("reading");
    // The signal only asks a running tool to stop; the loop still waits for it, so the total time can't end a question before the executor returns.
    const outcome = await input.executor.run(call.name, args.value, { chars: remaining, calls: free ? Infinity : limits.maxToolCalls - counted + 1, timeUp, waited: ms => void (stepWaited += ms), ...(input.budget.unit === "token" ? { stepChars } : {}) }, abort.signal);
    if (outcome.kind === "held_back") {
      if (!free) counted -= 1;
      return { content: refusalContent("held_back", HELD_BACK_MESSAGE), chars: 0, display: null, asked: outcome.asked };
    }
    if (outcome.kind !== "budget_exhausted" && outcome.calls !== undefined && outcome.calls > 1) {
      calls += outcome.calls - 1;
      if (!free) counted += outcome.calls - 1;
    }
    if (outcome.kind === "refused") return { content: outcome.content, chars: 0, display: outcome.display, fileId: outcome.fileId };
    if (outcome.kind === "budget_exhausted") return { exhausted: outcome.cut ?? "room" };
    if (outcome.content.length > remaining) return { exhausted: "room" };
    if (TEXT_READS.has(call.name)) textRead = true;
    return { content: outcome.content, chars: outcome.content.length, sourceNoteId: outcome.sourceNoteId, display: outcome.display, fileId: outcome.fileId, fileRead: outcome.fileRead, asked: outcome.asked, cut: outcome.cut };
  }
}

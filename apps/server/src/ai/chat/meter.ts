import type { UsageParts } from "@knotebook/shared";
import { wireTools, type ChatToolDef, type ChatWireMessage } from "../upstream.js";
import { measure, type ChatBudget } from "./budget.js";
import { LONGEST_BUDGET_EXHAUSTED_MESSAGE, LONGEST_CLOSING_REASON, refusalContent } from "./strings.js";

/** What is sent with every request of a question besides its messages. */
export interface ChatFixedText {
  system: string;
  tools: readonly ChatToolDef[];
  endingTools: readonly ChatToolDef[];
  /** Without the reason that goes before it when the reading was cut short; room for that is added here. */
  closingMessage: string;
}

/** The part of a question's messages that changes while it runs. */
export interface LoopMessages {
  history: readonly ChatWireMessage[];
  /** The model's calls and their results, after the question. */
  turn: readonly ChatWireMessage[];
  /** Characters of the reference list and the results; what a budget in characters counts as read. */
  toolChars: number;
}

export interface ChatMeterOpts {
  budget: ChatBudget;
  /** Tokens per estimated token, from an earlier report of the same model; 1 without one. */
  ratio: number;
  fixed: ChatFixedText;
  user: string;
  /** How much of the start of `user` is the reference list. */
  preloadedToolChars: number;
}

const RATIO_MIN = 0.7;
const RATIO_MAX = 3;
// Some servers may count only what wasn't cached, or cut the request silently. Too low a number would let requests outgrow the model; too high a one only stops the reading early.
const REPORT_MIN_SHARE = 0.4;
// The most tokens `measure` gives one character.
const TOKENS_PER_CHAR = 0.9;

export const usageRatio = (reported: number, estimated: number): number => Math.min(RATIO_MAX, Math.max(RATIO_MIN, reported / estimated));

const toolsText = (tools: readonly ChatToolDef[]): string => (tools.length === 0 ? "" : JSON.stringify(wireTools(tools)));
const sum = (p: UsageParts): number => p.fixed + p.memory + p.question + p.read;

/** For `chatBudget`, measured as the meter does, so that a budget in characters never leaves less to read than its reading limit. `aroundQuestion`: see `aroundQuestion` in context.ts. */
export function chatFixedChars(f: ChatFixedText, aroundQuestion: string): number {
  return f.system.length + toolsText([...f.tools, ...f.endingTools]).length + LONGEST_CLOSING_REASON.length + f.closingMessage.length + aroundQuestion.length;
}

function messageText(m: ChatWireMessage): string {
  if (m.role !== "assistant") return m.content;
  // Each id twice: its result repeats it, and counted here it is known before anything is read.
  const calls = (m.tool_calls ?? []).map(call => call.id + call.id + call.function.name + call.function.arguments);
  return [m.content ?? "", m.reasoning_content ?? "", m.reasoning ?? "", ...calls].join("");
}

export type ChatMeter = ReturnType<typeof createChatMeter>;

export function createChatMeter({ budget, fixed, user, preloadedToolChars, ratio: given }: ChatMeterOpts) {
  const { unit } = budget;
  const system = measure(unit, fixed.system);
  const allTools = measure(unit, toolsText([...fixed.tools, ...fixed.endingTools]));
  const longestClosing = measure(unit, LONGEST_CLOSING_REASON + fixed.closingMessage);
  const references = measure(unit, user.slice(0, preloadedToolChars));
  const question = measure(unit, user.slice(preloadedToolChars));
  const refusal = measure(unit, refusalContent("budget_exhausted", LONGEST_BUDGET_EXHAUSTED_MESSAGE));
  const sizes = new WeakMap<ChatWireMessage, number>();
  const sizeOf = (messages: readonly ChatWireMessage[]): number =>
    messages.reduce((n, m) => {
      const size = sizes.get(m) ?? measure(unit, messageText(m));
      sizes.set(m, size);
      return n + size;
    }, 0);

  let ratio = unit === "char" ? 1 : given;
  let report: { tokens: number; estimated: number } | null = null;
  let last: { parts: UsageParts; total: number; reported: boolean } | null = null;

  const partsOf = (m: LoopMessages, fixedSize: number): UsageParts => ({
    fixed: fixedSize,
    memory: sizeOf(m.history),
    question,
    read: unit === "char" ? m.toolChars : references + sizeOf(m.turn),
  });
  const predict = (estimated: number): number => {
    if (report === null) return estimated * ratio;
    // In proportion when there is less than was reported: `ratio` is bounded, so taking the difference off could leave next to nothing.
    return estimated < report.estimated ? (report.tokens * estimated) / report.estimated : report.tokens + (estimated - report.estimated) * ratio;
  };

  // Whichever the next request is: only the closing one has the closing message.
  const nextParts = (m: LoopMessages): UsageParts => partsOf(m, system + allTools + longestClosing);

  return {
    /** The whole of the next request, before it goes out. */
    predicted: (m: LoopMessages): number => predict(sum(nextParts(m))),
    /** What the history may measure for the next request to stay `free` below `sendMax`. Negative when the rest alone is over it. */
    historyMax(m: LoopMessages, free: number): number {
      const parts = nextParts(m);
      const target = budget.sendMax - free;
      // The reverse of `predict`.
      const estimated = report === null ? target / ratio : target < report.tokens ? (target * report.estimated) / report.tokens : report.estimated + (target - report.tokens) / ratio;
      return Math.floor(estimated - (sum(parts) - parts.memory));
    },
    /** The most that so many characters can take. */
    takes: (chars: number): number => (unit === "char" ? chars : chars * TOKENS_PER_CHAR * ratio),
    /** Called for each request as it goes out. `closing`: the closing message sent with it, null for a request after which more can be read. `withTools`: false when the server refused the request with them. */
    sending(m: LoopMessages, closing: string | null, withTools = true): void {
      const parts = partsOf(m, system + (withTools ? allTools : 0) + (closing === null ? 0 : measure(unit, closing)));
      last = { parts, total: Math.max(0, Math.round(predict(sum(parts)))), reported: false };
    },
    /** What the server said of the request last given to `sending`. */
    reported(tokens: number | null): void {
      if (unit === "char" || tokens === null || last === null) return;
      const estimated = sum(last.parts);
      if (estimated === 0 || tokens < estimated * REPORT_MIN_SHARE) return;
      ratio = usageRatio(tokens, estimated);
      report = { tokens, estimated };
      last = { ...last, total: tokens, reported: true };
    },
    last: () => last,
    /**
     * Characters a result may still have without the next request, whichever it is, going over `sendMax`; up to `readMin` in all also when it
     * would, because the history can then be cut to fit. `calls`: how many calls still need a result.
     */
    readable(m: LoopMessages, calls: number): number {
      const left = budget.sendMax - predict(sum(nextParts(m)));
      if (unit === "char") return Math.max(0, left, budget.readMin - m.toolChars);
      // Every call gets a result, if only the refusal.
      return Math.max(0, Math.floor((left - calls * refusal * ratio) / Math.max(1, TOKENS_PER_CHAR * ratio)));
    },
  };
}

/** What the reference list and the first reads share. `user`: without the list. */
export function referencesRoom(o: Omit<ChatMeterOpts, "preloadedToolChars"> & { history: readonly ChatWireMessage[]; toolResultChars: number }): number {
  if (o.budget.unit === "char") return o.toolResultChars;
  return createChatMeter({ ...o, preloadedToolChars: 0 }).readable({ history: o.history, turn: [], toolChars: 0 }, 0);
}

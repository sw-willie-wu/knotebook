import type { UsageUnit } from "@knotebook/shared";

export type { UsageUnit };

export interface ChatBudget {
  unit: UsageUnit;
  /** The whole: 100% of what is shown. */
  limit: number;
  /** Where the earlier conversation gets condensed. Never above `sendMax`. */
  condenseAt: number;
  /** A request is never planned above this. */
  sendMax: number;
  /** Characters a question may read whatever the conversation takes: the history makes way for them. */
  readMin: number;
}

// Not a setting: the usage display changes colour at the same share.
const CONDENSE_AT = 0.8;
// Left of a model's context for its reasoning and answer: a tenth, or 8,192 tokens where that is more and still within a fifth.
const RESERVE_SHARE = 0.1;
const RESERVE_TOKENS = 8_192;
const RESERVE_MAX_SHARE = 0.2;

export function chatBudget(o: {
  contextTokens: number | null;
  /** Everything sent that none of the three limits covers: system prompt, tool definitions, closing message, and what goes before the question about the open note. */
  fixedChars: number;
  limits: { questionChars: number; historyChars: number; toolResultChars: number };
}): ChatBudget {
  // A model whose context size is given is bounded by that alone; the history and reading limits are for the others.
  if (o.contextTokens !== null) {
    const limit = o.contextTokens;
    const sendMax = Math.floor(limit - Math.max(limit * RESERVE_SHARE, Math.min(RESERVE_TOKENS, limit * RESERVE_MAX_SHARE)));
    return { unit: "token", limit, sendMax, condenseAt: Math.min(Math.floor(limit * CONDENSE_AT), sendMax), readMin: 0 };
  }
  const limit = o.fixedChars + o.limits.questionChars + o.limits.historyChars + o.limits.toolResultChars;
  return { unit: "char", limit, sendMax: limit, condenseAt: Math.floor(limit * CONDENSE_AT), readMin: o.limits.toolResultChars };
}

// Han, kana, Hangul, Bopomofo, CJK punctuation and fullwidth forms.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u3000-\u303F\u30A0\u30FB\u30FC\uFF00-\uFF60\uFFE0-\uFFE6]/gu;
const SURROGATE_PAIR = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

/** `char`: the string's length. `token`: an estimate on the high side of 0.9 per CJK character and 0.32 per any other. */
export function measure(unit: UsageUnit, text: string): number {
  if (unit === "char") return text.length;
  const characters = text.length - (text.match(SURROGATE_PAIR)?.length ?? 0);
  const cjk = text.match(CJK)?.length ?? 0;
  // In hundredths: 10 × 0.9 in floating point rounds up to 10.
  return Math.ceil((cjk * 90 + (characters - cjk) * 32) / 100);
}

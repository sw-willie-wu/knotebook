import { chatBudget } from "../../src/ai/chat/budget.js";
import type { ChatLoopInput, ChatLoopLimits } from "../../src/ai/chat/loop.js";
import { chatFixedChars } from "../../src/ai/chat/meter.js";
import { CLOSING_MESSAGE } from "../../src/ai/chat/strings.js";

export type LoopLimits = ChatLoopLimits & { toolResultChars: number };
type Added = "budget" | "ratio" | "modelId" | "streamOptions";
export type LoopInput = Omit<ChatLoopInput, Added | "limits"> & Partial<Pick<ChatLoopInput, Added>> & { limits: LoopLimits };

/** A budget in characters that leaves exactly `limits.toolResultChars` for the reference list and the results. */
export function loopInput(o: LoopInput): ChatLoopInput {
  const fixed = { system: o.system, tools: o.tools, endingTools: (o.endingTools ?? []).map(t => t.def), closingMessage: o.closingMessage ?? CLOSING_MESSAGE };
  const rest = o.user.slice(o.preloadedToolChars) + o.history.map(m => m.content ?? "").join("");
  return {
    budget: chatBudget({ contextTokens: null, fixedChars: chatFixedChars(fixed, rest), limits: { questionChars: 0, historyChars: 0, toolResultChars: o.limits.toolResultChars } }),
    ratio: 1,
    modelId: "model-1",
    streamOptions: { taken: new Map(), key: "key-1" },
    ...o,
  };
}

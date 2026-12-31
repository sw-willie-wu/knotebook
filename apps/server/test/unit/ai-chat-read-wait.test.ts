import { describe, expect, it, vi } from "vitest";
import { chatBudget } from "../../src/ai/chat/budget.js";
import { createChatToolExecutor } from "../../src/ai/chat/executor.js";
import { runChatLoop, type ChatLoopEvent, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { closingAfterCut, CLOSING_MESSAGE } from "../../src/ai/chat/strings.js";
import { FixedWindowLimiter } from "../../src/http/rate-limit.js";
import type { McpToolCtx } from "../../src/mcp/context.js";
import { loopInput } from "./chat-loop-input.js";
import { callReply, startFakeUpstream, textReply, writeSse } from "./chat-upstream-fake.js";

const ARGS = { note_id: "5b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c90", section_ids: ["_top"] };

/** The person has used `used` of 120 reads. There is no database, so a read that isn't held back is refused as `internal`. */
function executor({ used = 90, windowMs = 1_500 } = {}) {
  const contentRead = new FixedWindowLimiter({ limit: 120, windowMs });
  for (let i = 0; i < used; i++) contentRead.consume("u");
  const ctx = { userId: "u", limiters: { contentRead }, log: { warn: vi.fn() }, db: {}, attachmentText: null } as unknown as McpToolCtx;
  return createChatToolExecutor({ ctx, limits: { searchLimit: 10, listNotesLimit: 10, listChars: 8_000 }, hasExtractor: false, conversationId: "c", scope: null, itemIds: new Set() });
}

describe("a read that isn't counted, when the person has a quarter of the reads of this minute left", () => {
  const read = async (o: { timeUp?: boolean; calls?: number; used?: number; stopAfter?: number } = {}) => {
    const stop = new AbortController();
    if (o.stopAfter !== undefined) setTimeout(() => stop.abort(), o.stopAfter);
    const from = performance.now();
    const outcome = await executor({ used: o.used }).run("read_note_section", ARGS, { chars: 10_000, calls: o.calls ?? Infinity, timeUp: () => o.timeUp === true }, stop.signal).catch((err: unknown) => ({ kind: "threw" as const, err }));
    return { outcome: outcome as ChatToolOutcome | { kind: "threw"; err: unknown }, ms: performance.now() - from };
  };

  it("waits for the next window", async () => {
    const { outcome, ms } = await read();
    expect(outcome.kind).toBe("refused");
    expect(ms).toBeGreaterThan(1_300);
  });

  it("tells how long it waited", async () => {
    let waited = 0;
    await executor().run("read_note_section", ARGS, { chars: 10_000, calls: Infinity, waited: ms => (waited += ms) }, new AbortController().signal);
    expect(waited).toBeGreaterThan(1_300);
  });

  it("with one more left it doesn't wait", async () => {
    expect((await read({ used: 89 })).ms).toBeLessThan(1_000);
  });

  it("isn't made when the time for reading is up", async () => {
    expect((await read({ timeUp: true })).outcome).toEqual({ kind: "budget_exhausted", cut: "time" });
  });

  it("with less than a page left of what the step may bring back, it is held back at once, and says what of", async () => {
    const from = performance.now();
    const run = (stepChars: number) => executor().run("read_note_section", ARGS, { chars: 10_000, calls: 5, stepChars }, new AbortController().signal);
    expect(await run(3_999)).toEqual({ kind: "held_back", asked: { of: ARGS.note_id, read: [], notSent: ARGS.section_ids } });
    expect((await run(4_000)).kind).toBe("refused");
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it("a counted read doesn't wait", async () => {
    const { outcome, ms } = await read({ timeUp: true, calls: 5 });
    expect(outcome.kind).toBe("refused");
    expect(ms).toBeLessThan(1_000);
  });

  it("a stop ends the wait at once", async () => {
    const { outcome, ms } = await read({ stopAfter: 100 });
    expect(outcome.kind).toBe("threw");
    expect(ms).toBeLessThan(900);
  });
});

describe("a question whose read waits", () => {
  const ask = async (o: { windowMs: number; timeoutMs: number; stopAfter?: number }) => {
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("read_note_section", ARGS) : textReply("Done.")));
    const stop = new AbortController();
    const events: ChatLoopEvent[] = [];
    const from = performance.now();
    const result = await runChatLoop(loopInput({
      upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
      system: "sys", history: [], user: "question", preloadedToolChars: 0,
      tools: [{ name: "read_note_section", description: "d", parameters: { type: "object", properties: {} } }],
      executor: executor({ windowMs: o.windowMs }),
      limits: { maxSteps: 16, timeoutMs: o.timeoutMs, idleMs: 500, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 400_000, responseBytes: 16_777_216 },
      budget: chatBudget({ contextTokens: 262_144, fixedChars: 0, limits: { questionChars: 0, historyChars: 0, toolResultChars: 0 } }),
      signal: stop.signal, chargeStep: () => true,
      emit: e => {
        events.push(e);
        if (o.stopAfter !== undefined && e.type === "activity" && e.state === "reading") setTimeout(() => stop.abort(), o.stopAfter);
      },
    }));
    return { result, ms: performance.now() - from, requests: up.requests, activity: events.flatMap(e => (e.type === "activity" ? [e.state] : [])) };
  };

  it("isn't taken for a silent model, shows that it is reading, and goes on", async () => {
    const r = await ask({ windowMs: 2_000, timeoutMs: 60_000 });
    expect(r.ms).toBeGreaterThan(1_300);
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
    expect(r.result.usage).not.toHaveProperty("readCut");
    expect(r.activity.slice(-2)).toEqual(["reading", "waiting"]);
  });

  it("the wait counts toward the question's time; when that for reading is up, the model answers and it is marked", async () => {
    const r = await ask({ windowMs: 60_000, timeoutMs: 6_000 });
    expect(r.ms).toBeGreaterThan(2_900);
    expect(r.requests).toHaveLength(2);
    expect(r.requests[1]!.tool_choice).toBe("none");
    expect(r.requests[1]!.messages.at(-1)!.content).toBe(closingAfterCut(CLOSING_MESSAGE, "time"));
    expect(r.result).toMatchObject({ status: "complete", answer: "Done.", usage: { readCut: "time" } });
  });

  it("the person stops it or leaves: it ends at once", async () => {
    const r = await ask({ windowMs: 60_000, timeoutMs: 60_000, stopAfter: 100 });
    expect(r.result).toMatchObject({ status: "stopped", code: "aborted" });
    expect(r.requests).toHaveLength(1);
    expect(r.ms).toBeLessThan(2_000);
  });
});

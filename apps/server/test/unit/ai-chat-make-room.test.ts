import { afterEach, describe, expect, it, vi } from "vitest";
import { chatBudget, type ChatBudget } from "../../src/ai/chat/budget.js";
import type { CondenseOutcome } from "../../src/ai/chat/condense.js";
import type { SeqTurn, StoredSummary } from "../../src/ai/chat/context.js";
import { runChatLoop, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { condenseConversation, createChatRoom } from "../../src/ai/chat/make-room.js";
import { chatFixedChars, createChatMeter, type ChatMeter, type LoopMessages } from "../../src/ai/chat/meter.js";
import { LONGEST_CLOSING_REASON } from "../../src/ai/chat/strings.js";
import type { StoredUsage } from "../../src/ai/chat/stored-usage.js";
import { carriedRatio, conversationUsage, omittedMessages, skipsCondensing, usageAfterCondensing, type MessageUsage } from "../../src/ai/chat/usage-view.js";
import type { Db } from "../../src/db/index.js";
import { loopInput, type LoopInput } from "./chat-loop-input.js";
import { c, callReply, startFakeUpstream, textReply, writeSse, type FakeHandler } from "./chat-upstream-fake.js";

afterEach(() => void vi.restoreAllMocks());

const FIXED = 15_000;
const LIMITS = { questionChars: 4_000, historyChars: 12_000, toolResultChars: 40_000 };
const chars = chatBudget({ contextTokens: null, fixedChars: FIXED, limits: LIMITS });
const tokens = (contextTokens: number) => chatBudget({ contextTokens, fixedChars: FIXED, limits: LIMITS });

const exchange = (seq: number, size: number, name = `n${seq}`): SeqTurn[] => [{ seq, role: "user", text: `${name}?` }, { seq: seq + 1, role: "assistant", text: `${name}!`.padEnd(size, "字") }];
const conversation = (...sizes: number[]): SeqTurn[] => sizes.flatMap((size, i) => exchange(i * 2 + 1, size));
const summaryTo = (throughSeq: number, text = "Asked\nFound"): StoredSummary => ({ fromSeq: 1, throughSeq, text, atSeq: 100 });
const condensedTo = (throughSeq: number, done = true): CondenseOutcome => ({ kind: "ok", summary: summaryTo(throughSeq), done });
const FAILED: CondenseOutcome = { kind: "failed", reason: "upstream" };

function room(budget: ChatBudget, turns: SeqTurn[], o: { outcome?: CondenseOutcome; summary?: StoredSummary | null; skip?: boolean; ratio?: number; question?: string } = {}) {
  const condense = vi.fn(async () => o.outcome ?? FAILED);
  const r = createChatRoom({ budget, turns, summary: o.summary ?? null, skipCondensing: o.skip ?? false, condense });
  // One character of English is 0.32 of a token, so the fixed part is about 4,800 tokens.
  const meter = createChatMeter({ budget, ratio: o.ratio ?? 1, fixed: { system: "x".repeat(FIXED - LONGEST_CLOSING_REASON.length), tools: [], endingTools: [], closingMessage: "" }, user: o.question ?? "q", preloadedToolChars: 0 });
  const signal = new AbortController().signal;
  const at = (history: LoopMessages["history"]): LoopMessages => ({ history, turn: [], toolChars: 0 });
  return {
    r, meter, condense, at,
    first: () => r.first(meter, 0, signal),
    next: (m: LoopMessages, closing = false) => r.next(m, { meter, closing, signal }),
    /** With this much read, in characters. */
    having: (history: LoopMessages["history"], read: number): LoopMessages => ({ history, turn: [{ role: "tool", tool_call_id: "k", content: "字".repeat(read) }], toolChars: read }),
    left: (history: LoopMessages["history"], m: ChatMeter = meter) => budget.sendMax - m.predicted(at(history)),
  };
}
const named = (history: LoopMessages["history"]) => history.map(m => (m.content ?? "").replaceAll("字", "").split("\n").at(-1));

describe("before the first request", () => {
  it("sends all of the conversation below 80%, condenses it from there on", async () => {
    // 80% of 71,000 is 56,800. Seven characters are the question and those of the conversation.
    const below = room(chars, conversation(30_000, 56_799 - FIXED - 30_000 - 1 - 6));
    const history = await below.first();
    expect(below.meter.predicted(below.at(history))).toBe(chars.condenseAt - 1);
    expect(below.condense).not.toHaveBeenCalled();
    expect(history).toHaveLength(4);
    expect(below.r.usage()).toEqual({});

    const at = room(chars, conversation(30_000, 56_800 - FIXED - 30_000 - 1 - 6), { outcome: condensedTo(2) });
    const condensed = await at.first();
    expect(at.condense).toHaveBeenCalledTimes(1);
    expect(named(condensed)).toEqual(["n3?", "n3!"]);
    expect(condensed[0]!.content).toContain(JSON.stringify("Asked\nFound"));
    expect(at.r.usage()).toEqual({ summary: true });
  });

  it("failing: the oldest questions are left out until the reading limit is free, and it is told", async () => {
    const s = room(chars, conversation(20_000, 20_000, 5_000, 5_000), { outcome: FAILED });
    const history = await s.first();
    expect(named(history)).toEqual(["n5?", "n5!", "n7?", "n7!"]);
    expect(s.left(history)).toBeGreaterThanOrEqual(LIMITS.toolResultChars);
    expect(s.r.usage()).toEqual({ omittedThroughSeq: 4, condenseFailed: true });
  });

  it("with a context size, 30% of it is what leaving out frees", async () => {
    const budget = tokens(65_536);
    const s = room(budget, conversation(20_000, 20_000, 10_000, 5_000), { outcome: FAILED });
    const history = await s.first();
    expect(named(history)).toEqual(["n3?", "n3!", "n5?", "n5!", "n7?", "n7!"]);
    expect(s.left(history)).toBeGreaterThanOrEqual(budget.limit * 0.3);
  });

  it("the question after a failure leaves out without trying, and doesn't say it failed", async () => {
    const s = room(chars, conversation(30_000, 14_000), { skip: true });
    expect(named(await s.first())).toEqual(["n3?", "n3!"]);
    expect(s.condense).not.toHaveBeenCalled();
    expect(s.r.usage()).toEqual({ omittedThroughSeq: 2 });
    expect(s.r.condensed()).toBe("skipped");
  });

  it("condensed in part: what is left goes along word for word if it fits, and is left out if it doesn't, which isn't a failure", async () => {
    const fits = room(chars, conversation(40_000, 5_000, 5_000), { outcome: condensedTo(2, false) });
    expect(named(await fits.first())).toEqual(["n3?", "n3!", "n5?", "n5!"]);
    expect(fits.r.usage()).toEqual({ summary: true });
    const doesNot = room(chars, conversation(20_000, 35_000, 9_000), { outcome: condensedTo(2, false) });
    expect(named(await doesNot.first())).toEqual(["n5?", "n5!"]);
    expect(doesNot.r.usage()).toEqual({ summary: true, omittedThroughSeq: 4 });
  });

  it.each([["characters", chars, LIMITS.toolResultChars], ["tokens", tokens(65_536), 65_536 * 0.3]] as const)("only one question, with a long answer: nothing to condense, the answer is trimmed until there is room to read (%s)", async (_unit, budget, free) => {
    const s = room(budget, conversation(40_000));
    const history = await s.first();
    expect(s.condense).not.toHaveBeenCalled();
    expect(s.left(history)).toBeGreaterThanOrEqual(free);
    expect(s.left(history)).toBeLessThan(free + 2);
    expect(s.r.usage()).toEqual({});
  });

  it("no room even without a history: the question goes out, with nothing of the answer", async () => {
    const s = room(tokens(16_384), conversation(4_000, 30_000), { outcome: FAILED, question: "字".repeat(8_000) });
    expect(await s.first()).toEqual([{ role: "user", content: "n3?" }]);
    expect(s.condense).toHaveBeenCalledTimes(1);
  });

  it("a small context: too little left to read a page condenses, but not for less than 2,000 characters", async () => {
    const budget = tokens(16_384);
    const worth = room(budget, conversation(2_100, 500), { outcome: condensedTo(2) });
    await worth.first();
    expect(worth.condense).toHaveBeenCalledTimes(1);
    const small = room(budget, conversation(1_900, 500));
    expect(named(await small.first())).toEqual(["n1?", "n1!", "n3?", "n3!"]);
    expect(small.condense).not.toHaveBeenCalled();
    expect(small.r.usage()).toEqual({});
  });

  it("the ratio of tokens to the estimate counts", async () => {
    const turns = conversation(15_000, 15_000);
    const plain = room(tokens(65_536), turns);
    await plain.first();
    expect(plain.condense).not.toHaveBeenCalled();
    const dense = room(tokens(65_536), turns, { ratio: 1.7 });
    expect(dense.left(await dense.first())).toBeGreaterThanOrEqual(65_536 * 0.3);
    expect(dense.condense).toHaveBeenCalledTimes(1);
  });
});

describe("before a later request", () => {
  it("below 80% nothing changes; from there on the older questions are condensed, once", async () => {
    const s = room(chars, conversation(10_000, 5_000), { outcome: condensedTo(2) });
    const history = await s.first();
    const early = s.having(history, 20_000);
    expect(await s.next(early)).toBe(early);
    const late = s.having(history, 30_000);
    const made = await s.next(late);
    expect(named(made.history)).toEqual(["n3?", "n3!"]);
    expect(made).toMatchObject({ turn: late.turn, toolChars: 30_000 });
    expect(s.r.usage()).toEqual({ summary: true });
    expect(await s.next(s.having(made.history, 45_000))).toMatchObject({ history: made.history });
    expect(s.condense).toHaveBeenCalledTimes(1);
  });

  it("only one question: reading goes on past 80% with the answer whole, and nothing failed", async () => {
    const s = room(chars, conversation(10_000));
    const m = s.having(await s.first(), 40_000);
    expect(s.meter.predicted(m)).toBeGreaterThan(chars.condenseAt);
    expect(await s.next(m)).toBe(m);
    expect(s.condense).not.toHaveBeenCalled();
    expect(s.r.usage()).toEqual({});
  });

  it("failing halfway: older questions are left out, the latest answer isn't trimmed for it", async () => {
    const budget = tokens(65_536);
    const s = room(budget, conversation(5_000, 20_000), { outcome: FAILED });
    const history = await s.first();
    expect(history).toHaveLength(4);
    const made = await s.next(s.having(history, 30_000));
    expect(made.history).toEqual(history.slice(2));
    expect(s.r.usage()).toEqual({ omittedThroughSeq: 2, condenseFailed: true });
  });

  it("over what may be sent, the latest answer is trimmed to fit", async () => {
    const s = room(chars, conversation(10_000));
    const m = s.having(await s.first(), 50_000);
    expect(s.meter.predicted(m)).toBeGreaterThan(chars.sendMax);
    const made = await s.next(m);
    expect(s.meter.predicted(made)).toBe(chars.sendMax);
    expect(named(made.history)).toEqual(["n1?", ""]);
  });

  it("an answer trimmed at first doesn't grow back once there is a summary", async () => {
    const s = room(tokens(65_536), conversation(1_000, 50_000), { outcome: condensedTo(2) });
    const before = await s.first();
    expect(s.condense).not.toHaveBeenCalled();
    const made = await s.next(s.having(before, 16_500));
    expect(s.condense).toHaveBeenCalledTimes(1);
    expect(made.history.at(-1)!.content!.length).toBeLessThanOrEqual(before.at(-1)!.content!.length);
  });

  it("condensed in part, and full again later: not condensed a second time", async () => {
    const s = room(chars, conversation(20_000, 20_000, 9_000), { outcome: condensedTo(2, false) });
    const history = await s.first();
    expect(named(history)).toEqual(["n3?", "n3!", "n5?", "n5!"]);
    const made = await s.next(s.having(history, 20_000));
    expect(named(made.history)).toEqual(["n5?", "n5!"]);
    expect(s.condense).toHaveBeenCalledTimes(1);
    expect(s.r.usage()).toEqual({ summary: true, omittedThroughSeq: 4 });
  });

  it("the closing request reads nothing more: no condensing for it, only what makes it fit", async () => {
    const full = room(chars, conversation(10_000, 5_000));
    const made = await full.next(full.having(await full.first(), 45_000), true);
    expect(named(made.history)).toEqual(["n3?", "n3!"]);
    expect(full.condense).not.toHaveBeenCalled();
    const s = room(chars, conversation(10_000, 5_000));
    const m = s.having(await s.first(), 35_000);
    expect(await s.next(m, true)).toBe(m);
    expect(s.condense).not.toHaveBeenCalled();
  });
});

describe("in the loop", () => {
  const TOOLS = [{ name: "list_notes", description: "Lists the notes.", parameters: { type: "object", properties: {} } }];
  const ask = async (handler: FakeHandler, over: Partial<LoopInput>) => {
    const up = await startFakeUpstream(handler);
    const result = await runChatLoop(
      loopInput({
        upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
        system: "S", history: [{ role: "user", content: "old" }], user: "question", preloadedToolChars: 0, tools: TOOLS,
        executor: { has: () => true, run: async (): Promise<ChatToolOutcome> => ({ kind: "ok", content: "read", display: { kind: "list", count: 0 } }) },
        limits: { maxSteps: 16, timeoutMs: 20_000, idleMs: 10_000, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 16_777_216 },
        signal: new AbortController().signal, chargeStep: () => true, emit: () => undefined, ...over,
      }),
    );
    return { result, requests: up.requests };
  };
  const reads: FakeHandler = (_b, res, n) => writeSse(res, n < 3 ? callReply("list_notes", {}, `k${n}`) : textReply("Done."));

  it("room is made before every request but the first, and what comes back is what is sent and measured", async () => {
    const seen: LoopMessages[] = [];
    const r = await ask(reads, {
      makeRoom: async m => {
        seen.push(m);
        return { history: [{ role: "user", content: "short" }], turn: m.turn.map(t => (t.role === "tool" ? { ...t, content: "x" } : t)), toolChars: 1 };
      },
    });
    expect(r.requests.map(q => q.messages[1]!.content)).toEqual(["old", "short", "short"]);
    expect(r.requests[2]!.messages.filter(m => m.role === "tool").map(m => m.content)).toEqual(["x", "x"]);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.toolChars).toBe(1 + "read".length);
    expect(r.result.usage!.parts).toMatchObject({ memory: "short".length, read: 1 });
  });

  const within = (timeoutMs: number) => ({ maxSteps: 16, timeoutMs, idleMs: timeoutMs, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 16_777_216 });
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  it("the time limit waits while room is being made, then goes on with what was left", async () => {
    let madeAt = 0;
    const r = await ask((_b, res, n) => {
      if (n === 1) setTimeout(() => writeSse(res, callReply("list_notes", {}, "k1")), 1_000);
      else res.writeHead(200, { "content-type": "text/event-stream" }).write(": wait\n\n");
    }, {
      limits: within(2_000),
      makeRoom: async m => {
        await wait(2_500);
        madeAt = performance.now();
        return m;
      },
    });
    expect(r.requests).toHaveLength(2);
    expect(r.result).toMatchObject({ status: "stopped", code: "time_limit" });
    expect(performance.now() - madeAt).toBeLessThan(1_700);
  });

  it("a stop ends it while room is being made, without waiting", async () => {
    const stop = new AbortController();
    const r = await ask(reads, {
      signal: stop.signal,
      makeRoom: (m, { signal }) => new Promise(resolve => {
        signal.addEventListener("abort", () => resolve({ ...m, history: [] }));
        stop.abort();
      }),
    });
    expect(r.result).toMatchObject({ status: "stopped", code: "aborted", answer: "" });
    // Of the request that went out, not of the one that didn't.
    expect(r.result.usage!.parts.memory).toBe("old".length);
    expect(r.requests).toHaveLength(1);
  });

  it.each([
    ["answered", async (m: LoopMessages) => m, "complete"],
    ["making room throws", async () => { throw new Error("no"); }, "error"],
  ] as const)("leaves no time limit running: %s", async (_name, makeRoom, status) => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    // Told from the others by its length: nothing else here waits for more than 100 seconds.
    const r = await ask(reads, { limits: { ...within(200_000), idleMs: 10_000 }, makeRoom });
    expect(r.result.status).toBe(status);
    const limits = set.mock.results.filter((_, i) => set.mock.calls[i]![1]! > 100_000).map(x => x.value as unknown);
    expect(limits.length).toBeGreaterThan(0);
    const cleared = clear.mock.calls.map(([timer]) => timer as unknown);
    for (const timer of limits) expect(cleared.includes(timer)).toBe(true);
  });
});

describe("a site without a context size", () => {
  // Below 80% before the first request, so all of it goes out at first.
  it.each([
    ["a long latest answer after a short one", [10, 41_000], FAILED],
    ["the same, condensed", [10, 41_000], condensedTo(2)],
    ["several answers", [13_000, 13_000, 13_000], FAILED],
  ] as const)("reads as much as its reading limit in one step, whatever the conversation takes, and no request goes over the whole: %s", async (_name, sizes, outcome) => {
    const tool = { name: "read", description: "", parameters: {} };
    const fixed = { system: "x".repeat(FIXED), tools: [tool], endingTools: [], closingMessage: "End." };
    const budget = chatBudget({ contextTokens: null, fixedChars: chatFixedChars(fixed, ""), limits: LIMITS });
    const s = room(budget, conversation(...sizes), { outcome });
    const history = await s.first();
    expect(history).toHaveLength(sizes.length * 2);
    const eleven = Array.from({ length: 11 }, (_, i) => c({ tool_calls: [{ index: i, id: `k${i}`, type: "function", function: { name: "read", arguments: "{}" } }] }));
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? [...eleven, c({}, "tool_calls")] : textReply("Done.")));
    const r = await runChatLoop(
      loopInput({
        upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false }, system: fixed.system, history, user: "q", preloadedToolChars: 0, tools: fixed.tools, closingMessage: fixed.closingMessage, budget,
        executor: { has: () => true, run: async (_n, _a, left): Promise<ChatToolOutcome> => (left.chars < 4_000 ? { kind: "budget_exhausted" } : { kind: "ok", content: "y".repeat(4_000), display: { kind: "list", count: 0 } }) },
        limits: { maxSteps: 16, timeoutMs: 20_000, idleMs: 10_000, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: LIMITS.toolResultChars, responseBytes: 16_777_216 },
        makeRoom: s.r.next, signal: new AbortController().signal, chargeStep: () => true, emit: () => undefined,
      }),
    );
    expect(r).toMatchObject({ status: "complete", toolChars: 40_000 });
    expect(r.usage!.total).toBeLessThanOrEqual(budget.sendMax);
  });
});

describe("condensing the conversation", () => {
  const turns = conversation(3_000, 3_000);
  const run = async (handler: FakeHandler, over: Partial<Parameters<typeof condenseConversation>[0]> = {}) => {
    const up = await startFakeUpstream(handler);
    const logs: object[] = [];
    const transaction = vi.fn(async () => undefined);
    const outcome = await condenseConversation({
      db: { transaction } as unknown as Db, log: { warn: obj => logs.push(obj) }, userId: "u", conversationId: "c", turns, earlier: null, budget: chars,
      upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false }, maxBytes: 1_000_000, charge: () => true, signal: new AbortController().signal, timeoutMs: 20_000, onActivity: () => undefined, ...over,
    });
    return { outcome, logs, transaction, requests: up.requests };
  };
  const SUMMARY = textReply("Asked\n- the harvest\nFound\n- May");

  it("tells of activity at once and then no more than every 3 seconds", async () => {
    const onActivity = vi.fn();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const done = run((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const pieces = ["Asked\n", "- a\n", "Found\n", "- b"];
      const next = (i: number) => {
        if (i === pieces.length) return void res.end(`data: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
        now += 2_000;
        res.write(`data: ${JSON.stringify(c({ content: pieces[i] }))}\n\n`);
        setTimeout(() => next(i + 1), 30);
      };
      next(0);
    }, { onActivity });
    expect((await done).outcome).toMatchObject({ kind: "ok" });
    // At 0, 4,000 and 8,000.
    expect(onActivity).toHaveBeenCalledTimes(3);
  });

  it("is given up after its time limit, and that is a failure, not a stop", async () => {
    const r = await run((_b, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).write(": wait\n\n"), { timeoutMs: 100 });
    expect(r).toMatchObject({ outcome: { kind: "failed", reason: "timeout" }, logs: [{ reason: "timeout", conversationId: "c" }] });
  });

  it("leaves no timer behind", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    await run((_b, res) => writeSse(res, SUMMARY), { timeoutMs: 200_000 });
    const timer = set.mock.results[set.mock.calls.findIndex(([, ms]) => ms === 200_000)]!.value as unknown;
    expect(clear.mock.calls.some(([t]) => (t as unknown) === timer)).toBe(true);
  });

  it("logs what failed without the text of either side", async () => {
    const upstream = await run((_b, res) => {
      res.writeHead(500);
      res.end("SECRET from the model server");
    });
    expect(upstream.logs).toEqual([{ userId: "u", conversationId: "c", reason: "upstream", status: 500, errName: "UpstreamError" }]);
    const failing = { transaction: async () => { throw new Error("Failed query: insert … params: the harvest"); } } as unknown as Db;
    const storage = await run((_b, res) => writeSse(res, SUMMARY), { db: failing });
    expect(storage.logs).toEqual([{ userId: "u", conversationId: "c", reason: "storage", code: null, constraint: null, name: "Error" }]);
    const rate = await run((_b, res) => writeSse(res, SUMMARY), { charge: () => false });
    expect(rate).toMatchObject({ outcome: { kind: "failed", reason: "rate" }, logs: [{ reason: "rate" }], requests: [] });
  });

  it("stopped: nothing is logged or stored", async () => {
    const r = await run((_b, res) => writeSse(res, SUMMARY), { signal: AbortSignal.abort() });
    expect(r).toMatchObject({ outcome: { kind: "aborted" }, logs: [], requests: [] });
    expect(r.transaction).not.toHaveBeenCalled();
  });
});

describe("the usage of a conversation", () => {
  const usage = (o: Partial<StoredUsage> = {}): StoredUsage => ({ unit: "token", limit: 65_536, total: 2_000, reported: true, parts: { fixed: 500, memory: 300, question: 100, read: 100 }, modelId: "m1", ...o });
  const messages = (...usages: Array<StoredUsage | null>): Array<MessageUsage & { id: string }> =>
    usages.flatMap((u, i) => [{ id: `q${i}`, seq: i * 2 + 1, role: "user", text: "q", usage: null }, { id: `a${i}`, seq: i * 2 + 2, role: "assistant", text: "a", usage: u }]);

  it("the ratio comes from the newest report of the same model", () => {
    expect(carriedRatio(messages(usage()), "m1")).toBe(2);
    expect(carriedRatio(messages(usage()), "m2")).toBe(1);
    expect(carriedRatio(messages(usage({ reported: false })), "m1")).toBe(1);
    expect(carriedRatio(messages(usage(), usage({ total: 1_500 }), usage({ reported: false, total: 9_000 }), null, usage({ modelId: "m2", total: 3_000 })), "m1")).toBe(1.5);
    expect(carriedRatio(messages(usage({ total: 90_000 })), "m1")).toBe(3);
  });

  it("condensing by hand is newer than the answers it has seen, not than those after it", () => {
    const summary = { ...summaryTo(2), atSeq: 4, usage: usage({ total: 700, reported: false, summary: true }) };
    expect(conversationUsage(messages(usage(), usage()), summary)).toMatchObject({ total: 700, summary: true, estimatedAfterCondensing: true, condense: "done" });
    expect(conversationUsage(messages(usage(), usage(), null), summary)).toMatchObject({ total: 700, condense: "ready" });
    const after = conversationUsage(messages(usage(), usage(), usage({ total: 900 })), summary);
    expect(after).toMatchObject({ total: 900, condense: "ready" });
    expect(after).not.toHaveProperty("estimatedAfterCondensing");
    expect(conversationUsage(messages(usage(), usage()), { ...summary, usage: null })).toMatchObject({ total: 2_000 });
    expect(conversationUsage(messages(null), null)).toBeUndefined();
  });

  it("what was left out counts messages, and only those the summary doesn't stand for", () => {
    const all = messages(null, null, null, usage({ omittedThroughSeq: 6 }), null);
    expect(omittedMessages(all, null)).toEqual({ throughMessageId: "a2", count: 6 });
    expect(omittedMessages(all, summaryTo(2))).toEqual({ throughMessageId: "a2", count: 4 });
    expect(omittedMessages(all, summaryTo(6))).toBeUndefined();
    expect(omittedMessages(messages(usage({ omittedThroughSeq: 2 }), usage()), null)).toBeUndefined();
  });
});

describe("condensed by hand", () => {
  const stored: StoredUsage = { unit: "token", limit: 65_536, total: 30_000, reported: true, parts: { fixed: 4_000, memory: 9_000, question: 1_000, read: 1_000 }, modelId: "m", omittedThroughSeq: 2, condenseFailed: true, readCut: "calls" };

  it("replaces the memory, keeps the other parts, the unit and the model's ratio, and drops what the answer had to say", () => {
    const usage = usageAfterCondensing(conversation(20_000, 100), stored, summaryTo(2));
    expect(usage.parts).toMatchObject({ fixed: 4_000, question: 1_000, read: 1_000 });
    expect(usage.parts.memory).toBeGreaterThan(30);
    expect(usage.parts.memory).toBeLessThan(500);
    expect(usage.total).toBe(Math.round((6_000 + usage.parts.memory) * 2));
    expect(usage).toMatchObject({ unit: "token", limit: 65_536, modelId: "m", reported: false, summary: true });
    for (const key of ["omittedThroughSeq", "condenseFailed", "readCut"]) expect(usage).not.toHaveProperty(key);
  });

  it.each([
    ["char", 60_000, 60_000],
    ["token", 65_536, 30_000],
  ] as const)("counts no more of the conversation than fits: %s", (unit, limit, total) => {
    const usage = usageAfterCondensing(conversation(100, 20_000, 20_000, 20_000, 100), { ...stored, unit, limit, total }, summaryTo(2));
    expect(usage.total).toBeLessThanOrEqual(limit);
    expect(usage.total).toBeGreaterThan(limit / 2);
  });
});

describe("after condensing failed", () => {
  const usage: StoredUsage = { unit: "char", limit: 71_000, total: 30_000, reported: false, parts: { fixed: 15_000, memory: 9_000, question: 1_000, read: 5_000 }, modelId: "m" };
  /** One answered question per letter: F failed, "." didn't, "-" ended before anything was sent. */
  const messages = (answers: string): MessageUsage[] => [...answers].flatMap((kind, i): MessageUsage[] => [
    { seq: i * 2 + 1, role: "user", text: "q", usage: null },
    { seq: i * 2 + 2, role: "assistant", text: "a", usage: kind === "-" ? null : kind === "F" ? { ...usage, condenseFailed: true } : usage },
  ]);
  const madeAt = (atSeq: number): StoredSummary => ({ fromSeq: 1, throughSeq: 1, text: "Asked\nFound", atSeq });

  it.each([
    ["", false],
    ["..", false],
    ["F", true],
    ["F.", false],
    ["F-", true],
    ["F.F", true],
    ["F.F....", true],
    ["F.F.....", false],
    ["F.F.....F....", true],
    ["F.F.....F.....", false],
  ])("one question goes without, or five after two failures in a row: %s", (answers, skips) => {
    expect(skipsCondensing(messages(answers), null)).toBe(skips);
  });

  it("a summary made since, by hand or by a question, starts over", () => {
    expect(skipsCondensing(messages("F.F"), madeAt(5))).toBe(true);
    expect(skipsCondensing(messages("F.F"), madeAt(6))).toBe(false);
    // The failures before it no longer count.
    expect(skipsCondensing(messages("F.F.F."), madeAt(8))).toBe(false);
    expect(skipsCondensing(messages("F.F.F."), madeAt(2))).toBe(true);
  });
});

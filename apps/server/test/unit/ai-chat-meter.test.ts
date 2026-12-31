import { describe, expect, it, vi } from "vitest";
import { chatBudget, measure, type ChatBudget } from "../../src/ai/chat/budget.js";
import { aroundQuestion, buildStep0Block, step0UserMessage, type OpenNote } from "../../src/ai/chat/context.js";
import { runChatLoop, type ChatEndingTool, type ChatToolBudget, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { chatFixedChars, createChatMeter, referencesRoom, usageRatio, type ChatFixedText } from "../../src/ai/chat/meter.js";
import { runReadSections, type SectionReader } from "../../src/ai/chat/read-sections.js";
import type { StoredUsage } from "../../src/ai/chat/stored-usage.js";
import { CLOSING_MESSAGE, LONGEST_CLOSING_REASON } from "../../src/ai/chat/strings.js";
import { toolResult } from "../../src/mcp/tool-result.js";
import { buildChatRequestBody, type ChatWireMessage } from "../../src/ai/upstream.js";
import { loopInput, type LoopInput, type LoopLimits } from "./chat-loop-input.js";
import { c, callReply, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./chat-upstream-fake.js";

const LIMITS: LoopLimits = { maxSteps: 16, timeoutMs: 20_000, idleMs: 10_000, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 16_777_216 };
const TOOLS = [{ name: "list_notes", description: "Lists the notes.", parameters: { type: "object", properties: {} } }];
const LIST = { kind: "list", count: 0 } as const;
const ok = (content: string, extra: Partial<Extract<ChatToolOutcome, { kind: "ok" }>> = {}): ChatToolOutcome => ({ kind: "ok", content, display: LIST, ...extra });
const tokens = (contextTokens: number): ChatBudget => chatBudget({ contextTokens, fixedChars: 0, limits: { questionChars: 0, historyChars: 0, toolResultChars: 0 } });
const reports = (prompt_tokens: unknown) => ({ choices: [], usage: { prompt_tokens } });
const sum = (u: StoredUsage) => u.parts.fixed + u.parts.memory + u.parts.question + u.parts.read;

/** The estimate of what was really sent, worked out from the request alone. */
function estimateOf(b: ChatRequestBody): number {
  const text = b.messages.map(m => {
    const calls = (m.tool_calls ?? []) as Array<{ id: string; function: { name: string; arguments: string } }>;
    return [m.content ?? "", m.reasoning_content ?? "", ...calls.map(k => k.id + k.id + k.function.name + k.function.arguments)].join("");
  });
  return [...text, b.tools ? JSON.stringify(b.tools) : ""].reduce((n, t) => n + measure("token", t), 0);
}

type Reply = unknown[] | number;
async function ask(handler: (b: ChatRequestBody, n: number) => Reply, over: Partial<LoopInput> = {}, run: (n: number, budget: ChatToolBudget) => ChatToolOutcome | Promise<ChatToolOutcome> = () => ok('{"ok":true}')) {
  const up = await startFakeUpstream((b, res, n) => {
    const r = handler(b, n);
    if (typeof r === "number") {
      res.writeHead(r);
      res.end('{"error":"no"}');
    } else writeSse(res, r);
  });
  let ran = 0;
  const budgets: ChatToolBudget[] = [];
  const charge = vi.fn(() => true);
  const result = await runChatLoop(
    loopInput({
      upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
      system: "You answer questions.",
      history: [],
      user: "question",
      preloadedToolChars: 0,
      tools: TOOLS,
      executor: {
        has: n => n === "list_notes",
        run: async (_n, _a, budget) => {
          budgets.push(budget);
          return run(++ran, budget);
        },
      },
      limits: LIMITS,
      signal: new AbortController().signal,
      chargeStep: charge,
      emit: () => undefined,
      ...over,
    }),
  );
  return { result, usage: result.usage, requests: up.requests, raw: up.raw, budgets, charge };
}
const read = (id = "k") => callReply("list_notes", {}, id);
const budget = tokens(65_536);

describe("a question's usage", () => {
  it("is that of the last request, not of all of them together", async () => {
    const r = await ask((_b, n) => [...(n < 3 ? read(`k${n}`) : textReply("Done.")), reports([400, 500, 600][n - 1])], { budget, history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "回答" }] });
    expect(r.usage).toMatchObject({ unit: "token", limit: 65_536, total: 600, reported: true, modelId: "model-1" });
    expect(sum(r.usage!)).toBe(estimateOf(r.requests[2]!));
    expect(r.usage!.parts).toMatchObject({ memory: measure("token", "earlier") + measure("token", "回答"), question: measure("token", "question") });
    expect(r.usage).not.toHaveProperty("readCut");
  });

  it("without a report of the last request: the earlier one and what was added since, corrected by it", async () => {
    let first = 0;
    const r = await ask((b, n) => (n === 1 ? [...read(), reports((first = estimateOf(b) * 2))] : textReply("Done.")), { budget }, () => ok("x".repeat(5_000)));
    const added = estimateOf(r.requests[1]!) - estimateOf(r.requests[0]!);
    expect(r.usage).toMatchObject({ total: first + added * 2, reported: false });
  });

  it("the same when the last request is stopped before it ends", async () => {
    const client = new AbortController();
    let first = 0;
    const r = await ask((b, n) => (n === 1 ? [...read(), reports((first = estimateOf(b)))] : [c({ content: "Half" }), c({ content: " more" })]), {
      budget,
      signal: client.signal,
      emit: e => {
        if (e.type === "delta") client.abort();
      },
    });
    expect(r.result).toMatchObject({ status: "stopped", code: "aborted" });
    expect(r.usage).toMatchObject({ total: first + estimateOf(r.requests[1]!) - estimateOf(r.requests[0]!), reported: false });
  });

  it("with no report at all: an estimate, still in tokens, corrected by the ratio given", async () => {
    const r = await ask(() => textReply("Done."), { budget, ratio: 1.5 });
    expect(r.usage).toMatchObject({ unit: "token", total: Math.round(estimateOf(r.requests[0]!) * 1.5), reported: false });
    expect(sum(r.usage!)).toBe(estimateOf(r.requests[0]!));
  });

  it("the closing request has the same tools and its own message", async () => {
    const r = await ask(b => (b.tool_choice === undefined ? read() : textReply("Done.")), { budget, limits: { ...LIMITS, maxSteps: 2 } });
    expect(r.requests[1]!.tool_choice).toBe("none");
    expect(r.usage!.parts.fixed).toBe(measure("token", "You answer questions.") + measure("token", JSON.stringify(r.requests[0]!.tools)) + measure("token", CLOSING_MESSAGE));
    expect(sum(r.usage!)).toBe(estimateOf(r.requests[1]!));
  });

  it("the closing request sent again without tools is counted without them", async () => {
    const r = await ask(b => (b.tool_choice !== undefined ? 400 : b.tools ? read() : textReply("Done.")), { budget, limits: { ...LIMITS, maxSteps: 2 } });
    expect(r.requests).toHaveLength(3);
    expect(sum(r.usage!)).toBe(estimateOf(r.requests[2]!));
  });

  it("a report far below the estimate isn't believed, one just above the line is", async () => {
    const low = await ask(b => [...textReply("Done."), reports(Math.floor(estimateOf(b) * 0.39))], { budget });
    expect(low.usage).toMatchObject({ total: estimateOf(low.requests[0]!), reported: false });
    const fine = await ask(b => [...textReply("Done."), reports(Math.ceil(estimateOf(b) * 0.41))], { budget });
    expect(fine.usage).toMatchObject({ total: Math.ceil(estimateOf(fine.requests[0]!) * 0.41), reported: true });
  });

  it.each([0, -5, "many", null, Number.MAX_SAFE_INTEGER])("a report of %j doesn't fail the question", async bad => {
    const r = await ask((_b, n) => [...(n === 1 ? read() : textReply("Done.")), reports(bad)], { budget });
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
  });

  it("is kept when the request fails, and null when none was sent", async () => {
    expect((await ask(() => 500, { budget })).usage).toMatchObject({ reported: false });
    const client = new AbortController();
    client.abort();
    expect((await ask(() => 500, { budget, signal: client.signal })).usage).toBeNull();
  });

  it("in characters: never asked for, and a report that comes anyway isn't used", async () => {
    const r = await ask((_b, n) => [...(n === 1 ? read() : textReply("Done.")), reports(7)], {}, () => ok("x".repeat(100)));
    for (const raw of r.raw) expect(raw).not.toContain("stream_options");
    expect(r.raw[0]).toBe(buildChatRequestBody({ model: "m", messages: [{ role: "system", content: "You answer questions." }, { role: "user", content: "question" }], tools: TOOLS }));
    expect(r.usage).toMatchObject({ unit: "char", reported: false, parts: { question: 8, read: 100 } });
    expect(r.usage!.total).toBe(sum(r.usage!));
  });
});

describe("a server that refuses stream_options", () => {
  const asksUsage = (b: ChatRequestBody) => "stream_options" in b;

  it.each([400, 422])("%i: the same step is sent again without it, once, and later questions don't ask", async status => {
    const streamOptions = { taken: new Map<string, boolean>(), key: "k1" };
    const handler = (b: ChatRequestBody): Reply => (asksUsage(b) ? status : b.messages.length === 2 ? read() : textReply("Done."));
    const r = await ask(handler, { budget, streamOptions });
    expect(r.result).toMatchObject({ status: "complete", answer: "Done.", steps: 2 });
    expect(r.requests.map(asksUsage)).toEqual([true, false, false]);
    const { stream_options: _s, ...rest } = r.requests[0]!;
    expect(r.requests[1]).toEqual(rest);
    expect(r.charge).toHaveBeenCalledTimes(1);
    expect([...streamOptions.taken]).toEqual([["k1", false]]);
    expect((await ask(handler, { budget, streamOptions })).requests.map(asksUsage)).toEqual([false, false]);
    expect((await ask(handler, { budget, streamOptions: { ...streamOptions, key: "k2" } })).requests.map(asksUsage)).toEqual([true, false, false]);
  });

  it("a server that has taken it before: a refusal is asked again without it, but later questions still ask", async () => {
    const streamOptions = { taken: new Map<string, boolean>(), key: "k1" };
    await ask(() => textReply("Done."), { budget, streamOptions });
    const r = await ask((_b, n) => (n === 1 ? 400 : textReply("Done.")), { budget, streamOptions });
    expect(r.requests.map(asksUsage)).toEqual([true, false]);
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
    expect((await ask(() => textReply("Done."), { budget, streamOptions })).requests.map(asksUsage)).toEqual([true]);
  });

  it("failing without it too: that error is the one told, and nothing is remembered", async () => {
    const streamOptions = { taken: new Map<string, boolean>(), key: "k1" };
    const r = await ask((_b, n) => (n === 1 ? 400 : 503), { budget, streamOptions });
    expect(r.requests).toHaveLength(2);
    expect(r.result).toMatchObject({ status: "error", code: "upstream_error", upstreamFailure: { status: 503 } });
    expect(streamOptions.taken.size).toBe(0);
  });

  it.each([401, 404, 429, 500])("%i isn't about it: not sent again", async status => {
    const streamOptions = { taken: new Map<string, boolean>(), key: "k1" };
    const r = await ask(() => status, { budget, streamOptions });
    expect(r.requests).toHaveLength(1);
    expect(streamOptions.taken.size).toBe(0);
  });
});

describe("what a question can still read", () => {
  it.each([
    [16_384, 1, "x"], [16_384, 1, "字"], [16_384, 1.3, "字"], [16_384, 3, "字"], [65_536, 3, "字"], [65_536, 0.7, "字"], [65_536, 3, "x"],
  ])("context %i, ratio %d, full of %s: the next request stays within sendMax", async (contextTokens, ratio, char) => {
    const b = tokens(contextTokens);
    const three = [c({ tool_calls: ["a", "b", "d"].map((id, index) => ({ index, id, type: "function", function: { name: "list_notes", arguments: "{}" } })) }), c({}, "tool_calls")];
    const r = await ask((_b, n) => (n === 1 ? three : textReply("Done.")), { budget: b, ratio }, (n, left) => ok(char.repeat(n === 1 ? Math.floor(left.chars / 2) : left.chars)));
    expect(r.budgets[0]!.chars).toBeGreaterThan(1_000);
    expect(estimateOf(r.requests[1]!) * ratio).toBeLessThanOrEqual(b.sendMax);
    if (char === "字" && ratio > 1.2) expect(estimateOf(r.requests[1]!) * ratio).toBeGreaterThan(b.sendMax * 0.94);
  });

  it("a first result that takes all there is leaves room for refusing the other calls of the step", async () => {
    const b = tokens(16_384);
    const calls = Array.from({ length: 8 }, (_, index) => ({ index, id: `k${index}`, type: "function", function: { name: "list_notes", arguments: "{}" } }));
    const r = await ask((_b, n) => (n === 1 ? [c({ tool_calls: calls }), c({}, "tool_calls")] : textReply("Done.")), { budget: b, ratio: 2 }, (n, left) => (n === 1 ? ok("字".repeat(left.chars)) : { kind: "budget_exhausted" }));
    expect(r.requests[1]!.messages.filter(m => m.role === "tool")).toHaveLength(8);
    expect(estimateOf(r.requests[1]!) * 2).toBeLessThanOrEqual(b.sendMax);
  });

  it("a report three times the estimate leaves a third as much", async () => {
    const b = tokens(65_536);
    const r = await ask((q, n) => (n === 1 ? [...read("k1"), reports(estimateOf(q) * 3)] : n === 2 ? read("k2") : textReply("Done.")), { budget: b }, (n, left) => ok(n === 1 ? "x" : "字".repeat(left.chars)));
    const unreported = await ask((_b, n) => (n === 1 ? read() : textReply("Done.")), { budget: b });
    expect(r.budgets[0]!.chars).toBeLessThan(unreported.budgets[0]!.chars / 2.5);
    expect(estimateOf(r.requests[2]!) * 3).toBeLessThanOrEqual(b.sendMax);
  });

  it("less than what was reported is predicted in proportion to it", () => {
    const meter = createChatMeter({ budget, ratio: 1, fixed: { system: "", tools: [], endingTools: [], closingMessage: "" }, user: "", preloadedToolChars: 0 });
    const holding = (chars: number) => ({ history: [], turn: [{ role: "tool" as const, tool_call_id: "k", content: "字".repeat(chars) }], toolChars: 0 });
    meter.sending(holding(60_000), null);
    meter.reported(27_000);
    meter.sending(holding(6_000), null);
    expect(meter.last()).toMatchObject({ total: 2_700, reported: false });
    expect(meter.readable(holding(6_000), 0)).toBe(Math.floor(budget.sendMax - 2_700 - measure("token", LONGEST_CLOSING_REASON) / 2));
  });

  it("only the first of two reads that don't fit together is sent; the other ends the reading for lack of room", async () => {
    const r = await ask((b, n) => (n <= 2 ? read(`k${n}`) : b.tool_choice === undefined ? read("late") : textReply("Done.")), { budget: tokens(16_384) }, () => ok("字".repeat(9_000)));
    expect(r.result).toMatchObject({ status: "complete", answer: "Done.", usage: { readCut: "room" } });
    expect(r.requests).toHaveLength(3);
  });

  const refusing = (content: string): ChatEndingTool & { prepare: ReturnType<typeof vi.fn> } => ({
    def: { name: "edit_notes", description: "e", parameters: { type: "object", properties: {} } },
    prepare: vi.fn(async () => ({ kind: "refused" as const, content })),
  });
  const thinkingSteps = (b: ChatRequestBody, n: number): Reply =>
    n <= 10 ? [c({ reasoning_content: "t".repeat(3_000) }), ...read(`k${n}`)] : n === 11 ? callReply("edit_notes", { edits: "e".repeat(30_000) }, "e1") : n === 12 ? read("k12") : textReply("Done.");

  it("in characters, neither reasoning nor a call's arguments take any of it, but what a refused call sends back does", async () => {
    const tool = refusing("r".repeat(700));
    const r = await ask(thinkingSteps, { endingTools: [tool] }, () => ok("x".repeat(100)));
    expect(r.budgets.map(b => b.chars)).toEqual([...Array.from({ length: 10 }, (_, i) => 40_000 - 100 * i), 40_000 - 1_000 - 700]);
    expect(tool.prepare.mock.calls[0]![2]).toBe(39_000);
    expect(r.usage!.parts.read).toBe(1_100 + 700);
    expect(r.result.toolChars).toBe(1_800);
  });

  it("in tokens, both do", async () => {
    const r = await ask(thinkingSteps, { budget: tokens(65_536), endingTools: [refusing("r".repeat(700))] }, () => ok("x".repeat(100)));
    expect(sum(r.usage!)).toBe(estimateOf(r.requests.at(-1)!));
    expect(r.usage!.parts.read).toBeGreaterThan(measure("token", "x".repeat(60_000)));
  });
});

describe("a reading that was cut short", () => {
  it("calls used up", async () => {
    const r = await ask(b => (b.tool_choice === undefined ? read() : textReply("Done.")), { limits: { ...LIMITS, maxToolCalls: 1 } });
    expect(r.usage).toMatchObject({ readCut: "calls" });
  });

  it("the first cause stays", async () => {
    const two = [c({ tool_calls: ["a", "b"].map((id, index) => ({ index, id, type: "function", function: { name: "list_notes", arguments: "{}" } })) }), c({}, "tool_calls")];
    const r = await ask((_b, n) => (n === 1 ? two : textReply("Done.")), { limits: { ...LIMITS, maxToolCalls: 1 } }, () => ok("x", { cut: "room" }));
    expect(r.usage).toMatchObject({ readCut: "room" });
  });

  const reader = (chars: number, truncated: readonly string[] = []): SectionReader => async a =>
    toolResult({ section: { id: a.section_id, level: 2, chars, markdown: "m".repeat(chars) }, truncated: truncated.includes(a.section_id), nextOffset: truncated.includes(a.section_id) ? chars : null, lastEdited: null });
  const five = ["aaaaaaaa", "bbbbbbbb", "cccccccc", "dddddddd", "eeeeeeee"];
  const sections = (ids: string[], b: ChatToolBudget, listChars: number, r = reader(1_000)) => runReadSections({ note_id: "n1", section_ids: ids }, r, b, listChars, [], new AbortController().signal);

  it("three of five sections fit what is left of the question: room, also when the model then answers", async () => {
    const out = await sections(five, { chars: 4_200, calls: 24 }, 8_000);
    expect(out).toMatchObject({ kind: "ok", count: 3, cut: "room" });
    const r = await ask((_b, n) => (n === 1 ? read() : textReply("Done.")), {}, () => ok("x", { cut: "room" }));
    expect(r.usage).toMatchObject({ readCut: "room" });
  });

  it("the last call allowed leaves sections, or the rest of one, unread: calls", async () => {
    expect(await sections(five, { chars: 40_000, calls: 2 }, 8_000)).toMatchObject({ kind: "ok", count: 2, cut: "calls" });
    expect(await sections(["aaaaaaaa"], { chars: 40_000, calls: 1 }, 8_000, reader(1_000, ["aaaaaaaa"]))).toMatchObject({ kind: "ok", cut: "calls" });
  });

  it("split by the size of one result, or read whole with the last call: not cut", async () => {
    const split = await sections(five, { chars: 40_000, calls: 24 }, 3_500);
    expect(split).toMatchObject({ kind: "ok" });
    expect(split).not.toHaveProperty("cut");
    expect(await sections(["aaaaaaaa"], { chars: 40_000, calls: 1 }, 8_000)).not.toHaveProperty("cut");
  });
});

describe("the budget and the reference list", () => {
  const fixed: ChatFixedText = { system: "s".repeat(3_730), tools: [{ name: "t", description: "d".repeat(6_900), parameters: {} }], endingTools: [{ name: "e", description: "d".repeat(4_300), parameters: {} }], closingMessage: CLOSING_MESSAGE };
  const openNote: OpenNote = { id: "0b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c91", title: "字".repeat(200), outsideReferences: true };
  const refs = Array.from({ length: 200 }, (_, i) => ({ referenceId: `r${i}`, kind: "note" as const, noteId: `n${i}`, title: "t".repeat(40), accessible: true })) as never[];
  const limits = { questionChars: 4_000, historyChars: 12_000, toolResultChars: 40_000 };
  const question = "字".repeat(4_000);
  const history: ChatWireMessage[] = [{ role: "user", content: "字".repeat(6_000) }, { role: "assistant", content: "字".repeat(6_000) }];

  it.each([[true, openNote], [true, null], [false, openNote], [false, null]])("in characters, with references %s and an open note: a full history and question still leave the whole reading limit", (hasRefs, open) => {
    const block = hasRefs ? buildStep0Block(refs, 0, { referencesListChars: 8_000, roomChars: 40_000 }) : null;
    const user = step0UserMessage(block, question, open);
    const around = aroundQuestion(hasRefs, open);
    expect(around.length).toBe(user.length - (block?.chars ?? 0) - question.length);
    const b = chatBudget({ contextTokens: null, fixedChars: chatFixedChars(fixed, around), limits });
    const preloadedToolChars = block?.chars ?? 0;
    const left = createChatMeter({ budget: b, ratio: 1, fixed, user, preloadedToolChars }).readable({ history, turn: [], toolChars: preloadedToolChars }, 1);
    expect(left).toBe(40_000 - preloadedToolChars);
    expect(referencesRoom({ budget: b, ratio: 1, fixed, user: around + question, history, toolResultChars: 40_000 })).toBe(40_000);
  });

  it.each([16_000, 40_000, 1_000_000])("in characters, a reading limit of %i keeps the same reserve as ever", roomChars => {
    const block = buildStep0Block(Array.from({ length: 2_000 }, () => refs[0]!), 0, { referencesListChars: 200_000, roomChars })!;
    expect(block.chars).toBeLessThanOrEqual(Math.min(200_000, roomChars - 8_000));
    expect(block.chars === 0 || !block.more || block.chars > Math.min(200_000, roomChars - 8_000) - 200).toBe(true);
  });

  it("a small context still lists references and leaves at least as much to read", () => {
    const b = tokens(16_384);
    const around = aroundQuestion(true, openNote);
    const o = { budget: b, ratio: 1, fixed, history: [] };
    const q = "How do the two plans differ?";
    const roomChars = referencesRoom({ ...o, user: around + q, toolResultChars: 40_000 });
    expect(roomChars).toBeLessThan(9_000);
    const block = buildStep0Block(refs, 0, { referencesListChars: 8_000, roomChars })!;
    expect(block.sent.length).toBeGreaterThan(20);
    const left = createChatMeter({ ...o, user: step0UserMessage(block, q, openNote), preloadedToolChars: block.chars }).readable({ history: [], turn: [], toolChars: block.chars }, 1);
    expect(left).toBeGreaterThanOrEqual(block.chars - 200);
  });

  it("with no room left, the references are only counted", () => {
    expect(buildStep0Block(refs, 0, { referencesListChars: 8_000, roomChars: 0 })).toMatchObject({ sent: [], more: true });
  });

  it("the ratio stays within 0.7 and 3", () => {
    expect([usageRatio(10, 100), usageRatio(120, 100), usageRatio(900, 100)]).toEqual([0.7, 1.2, 3]);
  });
});

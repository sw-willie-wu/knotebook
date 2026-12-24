import { readFileSync } from "node:fs";
import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { runChatLoop, type ChatLoopEvent, type ChatLoopLimits, type ChatToolBudget, type ChatToolExecutor } from "../../src/ai/chat/loop.js";
import { UpstreamError } from "../../src/ai/upstream.js";
import { callReply, recordedStrings, startFakeUpstream, startReplay, textReply, writeRecorded, writeSse, type FakeHandler, type FakeUpstream } from "./chat-upstream-fake.js";

const SIX = ["search_notes", "list_notes", "read_note_outline", "read_note_section", "list_note_references", "read_note_attachment"];
const OK = '{"ok":true}';
const fake = (): ChatToolExecutor & { run: ReturnType<typeof vi.fn> } => ({
  has: n => SIX.includes(n),
  run: vi.fn(async (_n: string, args: unknown, budget: ChatToolBudget) => {
    const a = (args ?? {}) as { note_id?: unknown; section_ids?: unknown };
    const ids = Array.isArray(a.section_ids) ? a.section_ids.length : 0;
    return {
      kind: "ok" as const,
      content: OK,
      display: { kind: "list" as const, count: 0 },
      ...(typeof a.note_id === "string" ? { sourceNoteId: a.note_id } : {}),
      ...(ids > 1 ? { calls: Math.min(ids, budget.calls) } : {}),
    };
  }),
});
const LIMITS: ChatLoopLimits = { maxSteps: 16, timeoutMs: 30_000, idleMs: 30_000, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 16_777_216 };
const ANSWER = "Answer after the recording.";
const answerAfter: FakeHandler = (_b, res) => writeSse(res, textReply(ANSWER));

async function loop(up: FakeUpstream, limits: Partial<ChatLoopLimits> = {}) {
  const exec = fake();
  const events: ChatLoopEvent[] = [];
  let charged = 0;
  const result = await runChatLoop({
    upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
    system: "sys", history: [], user: "q", preloadedToolChars: 0,
    tools: SIX.map(name => ({ name, description: "d", parameters: { type: "object", properties: {} } })),
    executor: exec,
    limits: { ...LIMITS, ...limits },
    signal: new AbortController().signal, chargeStep: () => (charged++, true), emit: e => events.push(e),
  });
  return { result, requests: up.requests, raw: up.raw, exec, events: joinDeltas(events), charged: () => charged };
}
/** Step n of the question is the given recorded response; other steps use `rest`. */
const mixed = (steps: Record<number, [string, number]>, rest: FakeHandler = answerAfter, opts: { gapMs?: number } = {}) =>
  startFakeUpstream((b, res: http.ServerResponse, n) => (steps[n] ? writeRecorded(res, steps[n]![0], steps[n]![1], opts) : rest(b, res, n)));

// An independent reading of a recorded response, so the expected requests don't come from the code under test.
type Recorded = { text: string; reasoning: { field: "reasoning_content" | "reasoning"; text: string } | null; calls: Array<{ id: string; name: string; argsText: string }> };
function recorded(label: string, n: number): Recorded {
  const lines = readFileSync(new URL(`./__fixtures__/chat-recorded/${label}.${String(n).padStart(2, "0")}.sse`, import.meta.url), "utf8").split("\n").filter(l => l.startsWith("data: {"));
  let text = "";
  let rc = "";
  let r = "";
  const calls: Recorded["calls"] = [];
  for (const l of lines) {
    const d = (JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: Record<string, unknown> }> }).choices?.[0]?.delta ?? {};
    if (typeof d.content === "string") text += d.content;
    if (typeof d.reasoning_content === "string") rc += d.reasoning_content;
    if (typeof d.reasoning === "string") r += d.reasoning;
    for (const tc of (d.tool_calls ?? []) as Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>) {
      if (typeof tc.index !== "number") throw new Error(`${label} #${n}: a tool call piece without index`);
      const c = (calls[tc.index] ??= { id: "", name: "", argsText: "" });
      c.id += tc.id ?? "";
      c.name += tc.function?.name ?? "";
      c.argsText += tc.function?.arguments ?? "";
    }
  }
  return { text, reasoning: rc ? { field: "reasoning_content", text: rc } : r ? { field: "reasoning", text: r } : null, calls };
}
const argsOf = (label: string, n: number, upTo?: number) => recorded(label, n).calls.slice(0, upTo).map(c => [c.name, JSON.parse(c.argsText) as unknown]);

const START = [{ role: "system", content: "sys" }, { role: "user", content: "q" }];
const WIRE_TOOLS = SIX.map(name => ({ type: "function", function: { name, description: "d", parameters: { type: "object", properties: {} } } }));
const assistant = (label: string, n: number) => {
  const s = recorded(label, n);
  return {
    role: "assistant",
    content: null,
    ...(s.reasoning ? { [s.reasoning.field]: s.reasoning.text } : {}),
    tool_calls: s.calls.map(c => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.argsText } })),
  };
};
const tool = (id: string, content = OK) => ({ role: "tool", tool_call_id: id, content });
/** `contents` is keyed by the call's position in the response; the other calls get OK. */
const turn = (label: string, n: number, contents: Record<number, string> = {}) => [assistant(label, n), ...recorded(label, n).calls.map((c, i) => tool(c.id, contents[i] ?? OK))];
const body = (messages: unknown[]) => ({ model: "m", stream: true, messages, tools: WIRE_TOOLS });
const rec = recordedStrings();
const closingBody = (messages: unknown[]) => ({ model: "m", stream: true, messages: [...messages, { role: "user", content: rec.closing }] });

const LIST = { kind: "list", count: 0 } as const;
const okEvents = (step: number, n: number): ChatLoopEvent[] => Array.from({ length: n }, () => ({ type: "tool", step, display: LIST }));
const failedEvent = (step: number, reason: "unknown_tool" | "invalid_arguments" | "budget_exhausted"): ChatLoopEvent => ({ type: "tool", step, display: { kind: "failed", reason } });
function joinDeltas(events: ChatLoopEvent[]): ChatLoopEvent[] {
  const out: ChatLoopEvent[] = [];
  for (const e of events) {
    const last = out.at(-1);
    if (e.type === "delta" && last?.type === "delta" && last.step === e.step) out[out.length - 1] = { ...last, text: last.text + e.text };
    else out.push(e);
  }
  return out;
}
const runs = (exec: ReturnType<typeof fake>) => exec.run.mock.calls.map(c => [c[0], c[1], c[2]] as const);
// Every earlier run returned OK, so the characters left drop by its length per run.
const budgets = (calls: number[]) => calls.map((n, i) => ({ chars: LIMITS.toolResultChars - OK.length * i, calls: n }));
const notesOf = (...pairs: Array<[string, number, number?]>) => [
  ...new Set(pairs.flatMap(([label, n, upTo]) => recorded(label, n).calls.slice(0, upTo).map(c => (JSON.parse(c.argsText) as { note_id?: string }).note_id).filter((x): x is string => typeof x === "string"))),
];

describe("whole recorded questions replayed through the loop", () => {
  it("at a step limit of 4, three steps read 7 times, the 4th request is the closing step without tools, and the model's answer is kept (a-step-limit)", async () => {
    const { result, requests, exec, events } = await loop(await startReplay("a-step-limit"), { maxSteps: 4 });
    const m1 = [...START, ...turn("a-step-limit", 1)];
    const m2 = [...m1, ...turn("a-step-limit", 2)];
    const m3 = [...m2, ...turn("a-step-limit", 3)];
    expect(requests).toEqual([body(START), body(m1), body(m2), closingBody(m3)]);
    expect(runs(exec)).toEqual([1, 2, 3].flatMap(n => argsOf("a-step-limit", n)).map(([name, args], i) => [name, args, budgets([24, 23, 18])[i]]));
    const answer = recorded("a-step-limit", 4).text;
    expect(result).toEqual({
      status: "complete", answer, steps: 4, toolCalls: 7, toolCounts: { read_note_outline: 2, read_note_section: 1 }, toolChars: 3 * OK.length,
      sourceNoteIds: notesOf(["a-step-limit", 1], ["a-step-limit", 3]),
    });
    expect(answer.trim()).not.toBe("");
    expect(events).toEqual([...okEvents(1, 1), ...okEvents(2, 1), ...okEvents(3, 1), { type: "delta", step: 4, text: answer }]);
  });

  it("at a step limit of 2, eight parallel calls run and the 2nd request is the closing step (b-step-limit)", async () => {
    const { result, requests, exec, events } = await loop(await startReplay("b-step-limit"), { maxSteps: 2 });
    expect(requests).toEqual([body(START), closingBody([...START, ...turn("b-step-limit", 1)])]);
    expect(runs(exec)).toEqual(argsOf("b-step-limit", 1).map(([name, args], i) => [name, args, budgets([24, 23, 22, 21, 20, 19, 18, 17])[i]]));
    const answer = recorded("b-step-limit", 2).text;
    expect(result).toEqual({
      status: "complete", answer, steps: 2, toolCalls: 8, toolCounts: { read_note_outline: 8 }, toolChars: 8 * OK.length, sourceNoteIds: notesOf(["b-step-limit", 1]),
    });
    expect(events).toEqual([...okEvents(1, 8), { type: "delta", step: 2, text: answer }]);
  });

  it("parallel multi-section reads past 24: the 4th read call gets the 1 read left, the last 4 calls of that response get budget_exhausted, and the 3rd request is the closing step (b-budget-exhausted)", async () => {
    const { result, requests, exec, events } = await loop(await startReplay("b-budget-exhausted"));
    const m1 = [...START, ...turn("b-budget-exhausted", 1)];
    const exhausted = { 4: rec.toolResults.budget_exhausted, 5: rec.toolResults.budget_exhausted, 6: rec.toolResults.budget_exhausted, 7: rec.toolResults.budget_exhausted };
    expect(requests).toEqual([body(START), body(m1), closingBody([...m1, ...turn("b-budget-exhausted", 2, exhausted)])]);
    const ran = [...argsOf("b-budget-exhausted", 1), ...argsOf("b-budget-exhausted", 2).slice(0, 4)];
    expect(runs(exec)).toEqual(ran.map(([name, args], i) => [name, args, budgets([24, 23, 22, 21, 20, 19, 18, 17, 16, 11, 5, 1])[i]]));
    const answer = recorded("b-budget-exhausted", 3).text;
    expect(result).toEqual({
      status: "complete", answer, steps: 3, toolCalls: 28, toolCounts: { read_note_outline: 8, read_note_section: 8 }, toolChars: 12 * OK.length,
      sourceNoteIds: notesOf(["b-budget-exhausted", 1]),
    });
    expect(events).toEqual([...okEvents(1, 8), ...okEvents(2, 4), ...Array.from({ length: 4 }, () => failedEvent(2, "budget_exhausted")), { type: "delta", step: 3, text: answer }]);
  });

  it("with reads to spare, every multi-section call uses one read per section, two-section calls included, and the 3rd request still has tools (b-budget-exhausted)", async () => {
    const { result, requests, exec } = await loop(await startReplay("b-budget-exhausted"), { maxToolCalls: 40 });
    const m1 = [...START, ...turn("b-budget-exhausted", 1)];
    expect(requests).toEqual([body(START), body(m1), body([...m1, ...turn("b-budget-exhausted", 2)])]);
    expect(runs(exec).map(r => r[2].calls)).toEqual([40, 39, 38, 37, 36, 35, 34, 33, 32, 27, 21, 17, 14, 9, 7, 5]);
    expect(result).toMatchObject({ status: "complete", answer: recorded("b-budget-exhausted", 3).text, steps: 3, toolCalls: 37 });
  });

  it("using exactly 24 reads by the end of step 2 is not a reason to close: the 3rd request still has tools and no closing message, and the model answers on its own (b-reads-used)", async () => {
    const { result, requests, exec, events } = await loop(await startReplay("b-reads-used"));
    const m1 = [...START, ...turn("b-reads-used", 1)];
    expect(requests).toEqual([body(START), body(m1), body([...m1, ...turn("b-reads-used", 2)])]);
    expect(runs(exec)).toEqual([...argsOf("b-reads-used", 1), ...argsOf("b-reads-used", 2)].map(([name, args], i) => [name, args, budgets([24, 23, 22, 21, 20, 19, 15, 10, 7, 4])[i]]));
    const preamble = recorded("b-reads-used", 1).text;
    const answer = recorded("b-reads-used", 3).text;
    expect(preamble.trim()).not.toBe("");
    expect(result).toEqual({
      status: "complete", answer, steps: 3, toolCalls: 24, toolCounts: { read_note_outline: 5, read_note_section: 5 }, toolChars: 10 * OK.length,
      sourceNoteIds: notesOf(["b-reads-used", 1]),
    });
    // The text before the calls was streamed, but it is not stored with the calls and is not the answer.
    expect(events).toEqual([{ type: "delta", step: 1, text: preamble }, ...okEvents(1, 5), ...okEvents(2, 5), { type: "delta", step: 3, text: answer }]);
  });

  it("an empty step after two reads is sent again byte for byte; the model calls a tool on the re-send, and the next step answers (a-resend)", async () => {
    const { result, requests, raw, exec, events, charged } = await loop(await startReplay("a-resend", answerAfter));
    const m1 = [...START, ...turn("a-resend", 1)];
    const m2 = [...m1, ...turn("a-resend", 2)];
    expect(requests).toEqual([body(START), body(m1), body(m2), body(m2), body([...m2, ...turn("a-resend", 4)])]);
    expect(raw[3]).toBe(raw[2]);
    expect(runs(exec)).toEqual([...argsOf("a-resend", 1), ...argsOf("a-resend", 2), ...argsOf("a-resend", 4)].map(([name, args], i) => [name, args, budgets([24, 23, 22])[i]]));
    expect(result).toEqual({
      status: "complete", answer: ANSWER, steps: 5, toolCalls: 3, toolCounts: { read_note_outline: 1, read_note_section: 2 }, toolChars: 3 * OK.length,
      sourceNoteIds: notesOf(["a-resend", 1]),
    });
    expect(events).toEqual([...okEvents(1, 1), ...okEvents(2, 1), ...okEvents(4, 1), { type: "delta", step: 5, text: ANSWER }]);
    expect(charged()).toBe(4);
  });

  it("an empty step that is empty again on the re-send: the 5th request is the 3rd request's messages plus the closing message, without tools (a-resend)", async () => {
    const { result, requests, raw, exec, events } = await loop(await mixed({ 1: ["a-resend", 1], 2: ["a-resend", 2], 3: ["a-resend", 3], 4: ["a-resend", 3] }));
    const m2 = [...START, ...turn("a-resend", 1), ...turn("a-resend", 2)];
    expect(requests).toEqual([body(START), body([...START, ...turn("a-resend", 1)]), body(m2), body(m2), closingBody(m2)]);
    expect(raw[3]).toBe(raw[2]);
    expect(requests[4]!.messages).toEqual([...requests[2]!.messages, { role: "user", content: rec.closing }]);
    expect(exec.run).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      status: "complete", answer: ANSWER, steps: 5, toolCalls: 2, toolCounts: { read_note_outline: 1, read_note_section: 1 }, toolChars: 2 * OK.length,
      sourceNoteIds: notesOf(["a-resend", 1]),
    });
    expect(events).toEqual([...okEvents(1, 1), ...okEvents(2, 1), { type: "delta", step: 5, text: ANSWER }]);
  });

  it("an empty step with one read left is sent again, and the re-send's call gets that last read (a-resend)", async () => {
    const { result, requests, raw, exec } = await loop(await startReplay("a-resend", answerAfter), { maxToolCalls: 3 });
    const m2 = [...START, ...turn("a-resend", 1), ...turn("a-resend", 2)];
    expect(requests).toEqual([body(START), body([...START, ...turn("a-resend", 1)]), body(m2), body(m2), body([...m2, ...turn("a-resend", 4)])]);
    expect(raw[3]).toBe(raw[2]);
    expect(runs(exec).map(r => r[2].calls)).toEqual([3, 2, 1]);
    expect(result).toMatchObject({ status: "complete", answer: ANSWER, steps: 5, toolCalls: 3 });
  });
});

describe("single recorded steps inside a question", () => {
  it("an empty tools-allowed step is not echoed: the same request is sent again, then an empty re-send leads to a closing step (a-cap12-b5-10)", async () => {
    const { result, requests, raw, events } = await loop(await mixed({ 1: ["a-step-limit", 1], 2: ["a-cap12-b5-10", 1], 3: ["a-cap12-b5-10", 1] }));
    const m1 = [...START, ...turn("a-step-limit", 1)];
    expect(requests).toEqual([body(START), body(m1), body(m1), closingBody(m1)]);
    expect(raw[2]).toBe(raw[1]);
    expect(requests[3]!.messages.filter(m => m.role === "assistant")).toHaveLength(1);
    expect(result).toEqual({
      status: "complete", answer: ANSWER, steps: 4, toolCalls: 1, toolCounts: { read_note_outline: 1 }, toolChars: OK.length, sourceNoteIds: notesOf(["a-step-limit", 1]),
    });
    expect(events).toEqual([...okEvents(1, 1), { type: "delta", step: 4, text: ANSWER }]);
  });

  it("length on a mid step with no call is upstream_length with the text kept (a-b5-24)", async () => {
    const { result, requests, events } = await loop(await mixed({ 1: ["a-step-limit", 1], 2: ["a-b5-24", 1] }));
    const answer = recorded("a-b5-24", 1).text;
    expect(answer.length).toBeGreaterThan(0);
    expect(requests).toEqual([body(START), body([...START, ...turn("a-step-limit", 1)])]);
    expect(result).toEqual({
      status: "stopped", code: "upstream_length", answer, steps: 2, toolCalls: 1, toolCounts: { read_note_outline: 1 }, toolChars: OK.length, sourceNoteIds: notesOf(["a-step-limit", 1]),
    });
    expect(events).toEqual([...okEvents(1, 1), { type: "delta", step: 2, text: answer }]);
  });

  it("length with no text and no call on a tools-allowed step is upstream_length with an empty answer (b-cap8-zh5-03)", async () => {
    const { result, requests, exec, events } = await loop(await mixed({ 1: ["b-cap8-zh5-03", 1] }));
    expect(requests).toEqual([body(START)]);
    expect(exec.run).not.toHaveBeenCalled();
    expect(result).toEqual({ status: "stopped", code: "upstream_length", answer: "", steps: 1, toolCalls: 0, toolCounts: {}, toolChars: 0, sourceNoteIds: [] });
    expect(events).toEqual([]);
  });

  it("a closing step cut by length is upstream_length with the text kept (b-closing-length)", async () => {
    const { result, requests, events } = await loop(await mixed({ 2: ["b-closing-length", 1] }, (_b, res) => writeSse(res, callReply("list_notes", {}))), { maxSteps: 2 });
    const answer = recorded("b-closing-length", 1).text;
    const listCall = { role: "assistant", content: null, tool_calls: [{ id: "call_list_notes", type: "function", function: { name: "list_notes", arguments: "{}" } }] };
    expect(answer.trim()).not.toBe("");
    expect(requests).toEqual([body(START), closingBody([...START, listCall, tool("call_list_notes")])]);
    expect(result).toEqual({ status: "stopped", code: "upstream_length", answer, steps: 2, toolCalls: 1, toolCounts: { list_notes: 1 }, toolChars: OK.length, sourceNoteIds: [] });
    expect(events).toEqual([...okEvents(1, 1), { type: "delta", step: 2, text: answer }]);
  });

  it("a closing step that ends with only reasoning: empty_answer when it ends at once, time_limit with an empty answer when the question's time runs out first (b-closing-unfinished)", async () => {
    const listCall = { role: "assistant", content: null, tool_calls: [{ id: "call_list_notes", type: "function", function: { name: "list_notes", arguments: "{}" } }] };
    const closing = closingBody([...START, listCall, tool("call_list_notes")]);
    const quick = await loop(await mixed({ 2: ["b-closing-unfinished", 1] }, (_b, res) => writeSse(res, callReply("list_notes", {}))), { maxSteps: 2 });
    expect(quick.requests).toEqual([body(START), closing]);
    expect(quick.result).toEqual({ status: "error", code: "empty_answer", answer: "", steps: 2, toolCalls: 1, toolCounts: { list_notes: 1 }, toolChars: OK.length, sourceNoteIds: [] });
    expect(quick.events).toEqual(okEvents(1, 1));
    // 7 events 200 ms apart: the 500 ms total runs out about 1.1 s before the stream would end, and each event resets the 1,000 ms idle limit 800 ms early.
    const slow = await loop(await mixed({ 2: ["b-closing-unfinished", 1] }, (_b, res) => writeSse(res, callReply("list_notes", {})), { gapMs: 200 }), { maxSteps: 2, timeoutMs: 500, idleMs: 1_000 });
    expect(slow.requests).toEqual([body(START), closing]);
    expect(slow.result).toEqual({ status: "stopped", code: "time_limit", answer: "", steps: 2, toolCalls: 1, toolCounts: { list_notes: 1 }, toolChars: OK.length, sourceNoteIds: [] });
    expect(slow.events).toEqual(okEvents(1, 1));
  });

  it("a stream of only tool-call argument pieces, each well within the idle limit but longer than it in total, is not idle; the cut 5th call is refused as invalid JSON (b-b5-v1-02)", async () => {
    // 60 pieces at least 20 ms apart take at least 1.2 s; each one resets the 500 ms idle limit 480 ms before it would fire.
    // Load stretches the gaps (about 80 ms each with every core busy), so the question's time and the test's own timeout leave room for that.
    const { result, requests, exec, events } = await loop(await mixed({ 1: ["b-b5-v1-02", 1] }, (_b, res) => writeSse(res, textReply("done")), { gapMs: 20 }), { idleMs: 500, timeoutMs: 120_000 });
    expect(recorded("b-b5-v1-02", 1).calls).toHaveLength(5);
    expect(requests).toEqual([body(START), body([...START, ...turn("b-b5-v1-02", 1, { 4: rec.toolResults.invalid_arguments_json })])]);
    expect(runs(exec)).toEqual(argsOf("b-b5-v1-02", 1, 4).map(([name, args], i) => [name, args, budgets([24, 23, 22, 21])[i]]));
    expect(result).toEqual({
      status: "complete", answer: "done", steps: 2, toolCalls: 5, toolCounts: { read_note_section: 5 }, toolChars: 4 * OK.length, sourceNoteIds: notesOf(["b-b5-v1-02", 1, 4]),
    });
    expect(events).toEqual([...okEvents(1, 4), failedEvent(1, "invalid_arguments"), { type: "delta", step: 2, text: "done" }]);
  }, 150_000);

  it("length cutting the 12th of 12 calls' arguments runs 11 and answers the 12th with the recorded invalid-JSON refusal (b-cap8-b8-02)", async () => {
    const { result, requests, exec, events } = await loop(await mixed({ 1: ["b-cap8-b8-02", 1] }));
    expect(requests).toEqual([body(START), body([...START, ...turn("b-cap8-b8-02", 1, { 11: rec.toolResults.invalid_arguments_json })])]);
    expect(runs(exec)).toEqual(argsOf("b-cap8-b8-02", 1, 11).map(([name, args], i) => [name, args, budgets([24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14])[i]]));
    expect(result).toEqual({
      status: "complete", answer: ANSWER, steps: 2, toolCalls: 12, toolCounts: { read_note_section: 12 }, toolChars: 11 * OK.length, sourceNoteIds: notesOf(["b-cap8-b8-02", 1, 11]),
    });
    expect(events).toEqual([...okEvents(1, 11), failedEvent(1, "invalid_arguments"), { type: "delta", step: 2, text: ANSWER }]);
  });

  it("tool names with a marker or suffix glued on are unknown_tool, not run, and refused with the recorded wording (a-c1-none-07, a-cap16-b8-05)", async () => {
    const a = await loop(await mixed({ 1: ["a-c1-none-07", 1] }));
    expect(a.exec.run).not.toHaveBeenCalled();
    expect(a.requests).toEqual([body(START), body([...START, ...turn("a-c1-none-07", 1, { 0: rec.toolResults.unknown_tool })])]);
    expect(a.result).toEqual({ status: "complete", answer: ANSWER, steps: 2, toolCalls: 1, toolCounts: { unknown: 1 }, toolChars: 0, sourceNoteIds: [] });
    expect(a.events).toEqual([failedEvent(1, "unknown_tool"), { type: "delta", step: 2, text: ANSWER }]);
    const b = await loop(await mixed({ 1: ["a-cap16-b8-05", 1] }));
    expect(b.exec.run).not.toHaveBeenCalled();
    const refusal = rec.toolResults.unknown_tool.replace("list_notes<|channel|>commentary", "read_note_section.json");
    expect(JSON.parse(refusal)).toEqual({ code: "unknown_tool", message: "No tool named read_note_section.json." });
    expect(b.requests).toEqual([body(START), body([...START, ...turn("a-cap16-b8-05", 1, { 0: refusal })])]);
    expect(b.result).toEqual({ status: "complete", answer: ANSWER, steps: 2, toolCalls: 1, toolCounts: { unknown: 1 }, toolChars: 0, sourceNoteIds: [] });
    expect(b.events).toEqual([failedEvent(1, "unknown_tool"), { type: "delta", step: 2, text: ANSWER }]);
  });

  it("a tool call on a step sent without tools ends the question as step_limit and is not run (a-d-08)", async () => {
    const { result, requests, exec, events } = await loop(await mixed({ 2: ["a-d-08", 1] }, (_b, res) => writeSse(res, callReply("list_notes", {}))), { maxSteps: 2 });
    const listCall = { role: "assistant", content: null, tool_calls: [{ id: "call_list_notes", type: "function", function: { name: "list_notes", arguments: "{}" } }] };
    expect(requests).toEqual([body(START), closingBody([...START, listCall, tool("call_list_notes")])]);
    expect(runs(exec)).toEqual([["list_notes", {}, budgets([24])[0]]]);
    expect(result).toEqual({ status: "stopped", code: "step_limit", answer: "", steps: 2, toolCalls: 1, toolCounts: { list_notes: 1 }, toolChars: OK.length, sourceNoteIds: [] });
    expect(events).toEqual(okEvents(1, 1));
  });

  it("a 400 before streaming is upstream_error with the size of the request that failed (a-ctx350)", async () => {
    const { result, requests, raw, events } = await loop(await mixed({ 1: ["a-ctx350", 1] }));
    const errorBody = readFileSync(new URL("./__fixtures__/chat-recorded/a-ctx350.01.sse", import.meta.url), "utf8");
    expect(requests).toEqual([body(START)]);
    expect(result).toEqual({
      status: "error", code: "upstream_error", answer: "", steps: 1, toolCalls: 0, toolCounts: {}, toolChars: 0, sourceNoteIds: [],
      upstreamFailure: { requestChars: raw[0]!.length, status: 400, bodyLength: errorBody.length, error: expect.any(UpstreamError) },
    });
    expect(events).toEqual([]);
  });
});

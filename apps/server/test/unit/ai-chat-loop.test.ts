import { getEventListeners } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { runChatLoop, type ChatLoopInput, type ChatToolExecutor, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { BUDGET_EXHAUSTED_MESSAGE, CLOSING_MESSAGE, CLOSING_WITHOUT_REFERENCES, INVALID_JSON_MESSAGE, READ_CUT_REASON, refusalContent, unknownToolMessage } from "../../src/ai/chat/strings.js";
import { UpstreamError } from "../../src/ai/upstream.js";
import { loopInput, type LoopInput, type LoopLimits } from "./chat-loop-input.js";
import { c, callReply, CLOSING_ADDED, emptyReply, recordedStrings, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./chat-upstream-fake.js";

describe("model-facing strings are the recorded ones, verbatim", () => {
  const rec = recordedStrings();
  it("closing message and the three refusals", () => {
    expect(CLOSING_MESSAGE).toBe(rec.closing + CLOSING_ADDED);
    expect(refusalContent("unknown_tool", unknownToolMessage("list_notes<|channel|>commentary"))).toBe(rec.toolResults.unknown_tool);
    expect(refusalContent("invalid_arguments", INVALID_JSON_MESSAGE)).toBe(rec.toolResults.invalid_arguments_json);
    expect(refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE.calls)).toBe(rec.toolResults.budget_exhausted.replace("The reading budget for this question is used up", READ_CUT_REASON.calls));
  });
});

const LIMITS: LoopLimits = { maxSteps: 4, timeoutMs: 10_000, idleMs: 5_000, stepTextChars: 1_000, maxToolCalls: 24, toolResultChars: 10_000, responseBytes: 4_194_304 };
const NAMES = ["search_notes", "list_notes", "read_note_outline", "read_note_section", "list_note_references"];
const TOOLS = NAMES.map(name => ({ name, description: "d", parameters: { type: "object", properties: {} } }));
const ok = (content = '{"ok":true}', extra: Partial<Extract<ChatToolOutcome, { kind: "ok" }>> = {}): ChatToolOutcome => ({ kind: "ok", content, display: { kind: "list", count: 0 }, ...extra });

type MockExecutor = ChatToolExecutor & { run: ReturnType<typeof vi.fn> };
function executor(run: ChatToolExecutor["run"] = async () => ok()): MockExecutor {
  return { has: (n: string) => NAMES.includes(n), run: vi.fn(run) } as MockExecutor;
}

function base(baseUrl: string, over: Partial<LoopInput> = {}): ChatLoopInput {
  return loopInput({
    upstream: { baseUrl, model: "m", hasStoredKey: false },
    system: "sys",
    history: [],
    user: "question",
    preloadedToolChars: 0,
    tools: TOOLS,
    executor: executor(),
    limits: LIMITS,
    signal: new AbortController().signal,
    chargeStep: () => true,
    emit: () => undefined,
    ...over,
  });
}

async function loop(handler: (body: ChatRequestBody, n: number) => unknown[] | "400", over: Partial<LoopInput> = {}) {
  const up = await startFakeUpstream((body, res, n) => {
    const r = handler(body, n);
    if (r === "400") {
      res.writeHead(400);
      res.end('{"error":"bad"}');
      return;
    }
    writeSse(res, r);
  });
  const events: unknown[] = [];
  const input = base(up.baseUrl, { emit: e => events.push(e), ...over });
  const result = await runChatLoop(input);
  return { result, requests: up.requests, raw: up.raw, events: events.filter(e => !isActivity(e)), exec: input.executor as MockExecutor };
}
const isActivity = (e: unknown) => (e as { type: string }).type === "activity";
const lastMessage = (b: ChatRequestBody) => b.messages[b.messages.length - 1];
const closingCount = (b: ChatRequestBody) => b.messages.filter(m => m.role === "user" && String(m.content).endsWith(CLOSING_MESSAGE)).length;

describe("runChatLoop: steps and the closing step", () => {
  it("no tool call → complete; the answer is the step's text", async () => {
    const { result, requests } = await loop(() => textReply("Answer."));
    expect(result).toMatchObject({ status: "complete", answer: "Answer.", steps: 1 });
    expect(result.code).toBeUndefined();
    expect(requests[0]!.tools).toHaveLength(NAMES.length);
    expect(closingCount(requests[0]!)).toBe(0);
  });

  it("at the step cap the request allows no call and ends with CLOSING_MESSAGE exactly once, and the model answers", async () => {
    const { result, requests } = await loop(b => (b.tool_choice === undefined ? callReply("list_notes", {}) : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 3 } });
    expect(requests).toHaveLength(3);
    expect(requests[2]!.tool_choice).toBe("none");
    expect(lastMessage(requests[2]!)).toEqual({ role: "user", content: CLOSING_MESSAGE });
    expect(closingCount(requests[2]!)).toBe(1);
    expect(requests.slice(0, 2).every(b => closingCount(b) === 0)).toBe(true);
    expect(result).toMatchObject({ status: "complete", answer: "Done." });
  });

  it("without tools: a call made anyway is unknown_tool and never reaches the executor; after two empty steps the given closing message is sent instead of CLOSING_MESSAGE", async () => {
    const exec = executor();
    const { result, requests, events } = await loop((_b, n) => (n === 1 ? callReply("search_notes", { query: "a" }) : n <= 3 ? emptyReply() : textReply("From memory.")), { tools: [], executor: exec, limits: { ...LIMITS, maxSteps: 8 }, closingMessage: CLOSING_WITHOUT_REFERENCES });
    expect(exec.run).not.toHaveBeenCalled();
    expect(events[0]).toEqual({ type: "tool", step: 1, display: { kind: "failed", reason: "unknown_tool" } });
    expect(requests).toHaveLength(4);
    for (const r of requests) expect("tools" in r).toBe(false);
    expect(requests.slice(0, 3).some(r => lastMessage(r)!.content === CLOSING_WITHOUT_REFERENCES)).toBe(false);
    expect(lastMessage(requests[3]!)).toEqual({ role: "user", content: CLOSING_WITHOUT_REFERENCES });
    expect(closingCount(requests[3]!)).toBe(0);
    expect(result).toMatchObject({ status: "complete", answer: "From memory." });
  });

  it("a cap of 100 steps gives 99 tool steps and then the closing step", async () => {
    const exec = executor();
    const { result, requests } = await loop(b => (b.tool_choice === undefined ? callReply("list_notes", {}) : textReply("Done.")), { executor: exec, limits: { ...LIMITS, maxSteps: 100, maxToolCalls: 120, timeoutMs: 60_000 } });
    expect(exec.run).toHaveBeenCalledTimes(99);
    expect(requests).toHaveLength(100);
    expect(lastMessage(requests[99]!)).toEqual({ role: "user", content: CLOSING_MESSAGE });
    expect(result).toMatchObject({ status: "complete", answer: "Done.", steps: 100 });
  }, 60_000);

  it("tool calls on the step-cap closing step are not executed → stopped step_limit, streamed text kept", async () => {
    const exec = executor();
    const { result } = await loop(() => [c({ content: "partial" }), ...callReply("list_notes", {})], { executor: exec, limits: { ...LIMITS, maxSteps: 3 } });
    expect(result).toMatchObject({ status: "stopped", code: "step_limit", answer: "partial" });
    expect(exec.run).toHaveBeenCalledTimes(2);
  });

  it("a tool-calling step is echoed with content null even when it streamed text, and its reasoning in the field it came in", async () => {
    const { requests } = await loop((b, n) => (n === 1 ? [c({ reasoning_content: "r", reasoning: "r" }), c({ content: "looking" }), ...callReply("list_notes", {}, "call_1")] : textReply("ok")));
    expect(requests[1]!.messages.find(m => m.role === "assistant")).toEqual({
      role: "assistant",
      content: null,
      reasoning_content: "r",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "list_notes", arguments: "{}" } }],
    });
    expect(requests[1]!.messages.find(m => m.role === "tool")).toEqual({ role: "tool", tool_call_id: "call_1", content: '{"ok":true}' });
  });

  it("reasoning only in `reasoning` is echoed as `reasoning`, never as both", async () => {
    const { requests } = await loop((b, n) => (n === 1 ? [c({ reasoning: "t" }), ...callReply("list_notes", {})] : textReply("ok")));
    const assistant = requests[1]!.messages.find(m => m.role === "assistant")!;
    expect(assistant.reasoning).toBe("t");
    expect("reasoning_content" in assistant).toBe(false);
  });

  it("a server that rejects a tool step without echoed reasoning_content still answers", async () => {
    const { result } = await loop((b, n) => {
      if (n === 1) return [c({ reasoning_content: "need" }), ...callReply("list_notes", {})];
      return typeof b.messages.find(m => m.role === "assistant")?.reasoning_content === "string" ? textReply("ok") : "400";
    });
    expect(result.status).toBe("complete");
  });

  it("length with no call on a tools-allowed step is upstream_length with the text kept", async () => {
    const { result, requests } = await loop(() => [c({ content: "cut off" }), c({}, "length")]);
    expect(requests[0]!.tools).toBeDefined();
    expect(result).toMatchObject({ status: "stopped", code: "upstream_length", answer: "cut off", steps: 1 });
  });

  it("reasoning longer than stepTextChars neither counts toward the step text limit nor reaches the client", async () => {
    const { result, events } = await loop(() => [c({ reasoning_content: "x".repeat(50) }), ...textReply("ok")], { limits: { ...LIMITS, stepTextChars: 10 } });
    expect(result).toMatchObject({ status: "complete", answer: "ok" });
    expect(
      events
        .filter((e): e is { type: "delta"; text: string } => (e as { type: string }).type === "delta")
        .map(e => e.text)
        .join(""),
    ).toBe("ok");
  });

  it("streamed text past stepTextChars → answer_limit, the part within the cap kept, the chunk that crossed it not streamed, no further request", async () => {
    const { result, events, requests } = await loop(() => [c({ content: "a".repeat(900) }), c({ content: "b".repeat(300) }), ...callReply("list_notes", {})]);
    expect(result).toMatchObject({ status: "stopped", code: "answer_limit", answer: "a".repeat(900) + "b".repeat(100) });
    expect(events).toEqual([{ type: "delta", step: 1, text: "a".repeat(900) }]);
    expect(requests).toHaveLength(1);
  });

  it("the text cap is per step: text streamed on a tool-calling step doesn't count toward the next step's", async () => {
    const { result } = await loop((b, n) => (n === 1 ? [c({ content: "a".repeat(800) }), ...callReply("list_notes", {})] : textReply("b".repeat(800))));
    expect(result).toMatchObject({ status: "complete", answer: "b".repeat(800), steps: 2 });
  });
});

describe("runChatLoop: an empty tools-allowed step", () => {
  it("is not an answer: the next request is the same request again, byte for byte, charged as a step, with no event", async () => {
    let charged = 0;
    const { result, requests, raw, events } = await loop((b, n) => (n === 1 ? emptyReply() : textReply("Real answer.")), { chargeStep: () => (charged++, true) });
    expect(raw).toHaveLength(2);
    expect(raw[1]).toBe(raw[0]);
    expect(requests[1]!.tools).toHaveLength(NAMES.length);
    expect(closingCount(requests[1]!)).toBe(0);
    expect(charged).toBe(1);
    expect(events.filter(e => (e as { step: number }).step === 1)).toEqual([]);
    expect(result).toMatchObject({ status: "complete", answer: "Real answer.", steps: 2 });
  });

  it("empty again after the re-send: the next step is the closing step, without either empty step's assistant message, with CLOSING_MESSAGE once", async () => {
    let charged = 0;
    const { result, requests } = await loop((b, n) => (n <= 2 ? emptyReply() : textReply("Real answer.")), { chargeStep: () => (charged++, true) });
    expect(requests).toHaveLength(3);
    expect(requests[2]!.tool_choice).toBe("none");
    expect(requests[2]!.messages.filter(m => m.role === "assistant")).toEqual([]);
    expect(requests[2]!.messages.map(m => m.role)).toEqual(["system", "user", "user"]);
    expect(lastMessage(requests[2]!)).toEqual({ role: "user", content: CLOSING_MESSAGE });
    expect(closingCount(requests[2]!)).toBe(1);
    expect(charged).toBe(2);
    expect(result).toMatchObject({ status: "complete", answer: "Real answer.", steps: 3 });
  });

  it("an empty closing step ends empty_answer, status error, empty text; sources from earlier reads are kept", async () => {
    const exec = executor(async () => ok("{}", { sourceNoteId: "n1" }));
    const { result, requests } = await loop((b, n) => (n === 1 ? callReply("read_note_outline", { note_id: "n1" }) : emptyReply()), { executor: exec });
    expect(requests).toHaveLength(4);
    expect(result).toMatchObject({ status: "error", code: "empty_answer", answer: "", steps: 4, sourceNoteIds: ["n1"] });
  });

  it("the re-send counts toward the step cap: empty, the re-send calls a tool, another call, then the cap step is the closing step", async () => {
    const { result, requests } = await loop((b, n) => (n === 1 ? emptyReply() : b.tool_choice === undefined ? callReply("list_notes", {}) : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 4 } });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tool_choice).toBe("none");
    expect(closingCount(requests[3]!)).toBe(1);
    expect(result).toMatchObject({ status: "complete", answer: "Done.", steps: 4 });
  });

  it("empty at step cap − 1: no re-send; the closing step is the cap step and there is no request after it", async () => {
    const { result, requests } = await loop((b, n) => (n <= 2 ? callReply("list_notes", {}) : emptyReply()), { limits: { ...LIMITS, maxSteps: 4 } });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tool_choice).toBe("none");
    expect(closingCount(requests[3]!)).toBe(1);
    expect(result.code).toBe("empty_answer");
  });

  it("empty at step cap − 1, then a tool call on the cap step: empty_answer, not step_limit, and the call isn't run", async () => {
    const exec = executor();
    const { result, requests } = await loop((b, n) => (n === 3 ? emptyReply() : callReply("list_notes", {})), { executor: exec, limits: { ...LIMITS, maxSteps: 4 } });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tool_choice).toBe("none");
    expect(result).toMatchObject({ status: "error", code: "empty_answer", answer: "" });
    expect(exec.run).toHaveBeenCalledTimes(2);
  });

  it("an empty step whose text is only whitespace sends no delta", async () => {
    const { result, events } = await loop((b, n) => (n === 1 ? [c({ content: "\n\n" }), c({}, "stop")] : textReply("A")));
    expect(events).toEqual([{ type: "delta", step: 2, text: "A" }]);
    expect(result).toMatchObject({ status: "complete", answer: "A", steps: 2 });
  });

  it("empty on the cap step itself ends empty_answer with no further request", async () => {
    const { result, requests } = await loop((b, n) => (n < 2 ? callReply("list_notes", {}) : emptyReply()), { limits: { ...LIMITS, maxSteps: 2 } });
    expect(requests).toHaveLength(2);
    expect(result.code).toBe("empty_answer");
  });

  it("a second empty step later in the question goes straight to the closing step", async () => {
    const { result, requests } = await loop((b, n) => (n === 1 || n === 3 ? emptyReply() : b.tool_choice === undefined ? callReply("list_notes", {}) : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 8 } });
    expect(requests).toHaveLength(4);
    expect(requests[1]!.tools).toHaveLength(NAMES.length);
    expect(requests[3]!.tool_choice).toBe("none");
    expect(closingCount(requests[3]!)).toBe(1);
    expect(result).toMatchObject({ status: "complete", answer: "Done.", steps: 4 });
  });

  it("no re-send when all reads are used: the next step is the closing step", async () => {
    const { result, requests } = await loop((b, n) => (n === 1 ? callReply("list_notes", {}) : n === 2 ? emptyReply() : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 8, maxToolCalls: 1 } });
    expect(requests).toHaveLength(3);
    expect(requests[1]!.tools).toHaveLength(NAMES.length);
    expect(requests[2]!.tool_choice).toBe("none");
    expect(result).toMatchObject({ status: "complete", answer: "Done." });
  });

  it("a tool call on the closing step that followed an empty step ends empty_answer, not step_limit, and isn't run", async () => {
    const exec = executor();
    const { result, requests } = await loop((b, n) => (n <= 2 ? emptyReply() : callReply("list_notes", {})), { executor: exec });
    expect(requests).toHaveLength(3);
    expect(result).toMatchObject({ status: "error", code: "empty_answer", answer: "" });
    expect(exec.run).not.toHaveBeenCalled();
  });
});

describe("runChatLoop: tool execution rules", () => {
  it("a long invented name is cut so the refusal stays short", () => {
    expect(unknownToolMessage("x".repeat(5_000)).length).toBeLessThanOrEqual(200);
  });

  it("a name the executor has but this step did not offer is refused as unknown_tool and never run", async () => {
    const exec = { has: (n: string) => n === "read_note_attachment" || NAMES.includes(n), run: vi.fn(async () => ok()) } as MockExecutor;
    const { requests } = await loop((b, n) => (n === 1 ? callReply("read_note_attachment", { note_id: "n", upload_id: "u" }) : textReply("ok")), { executor: exec });
    expect(exec.run).not.toHaveBeenCalled();
    expect(requests[1]!.messages.filter(m => m.role === "tool").map(m => m.content)).toEqual([refusalContent("unknown_tool", unknownToolMessage("read_note_attachment"))]);
  });

  it("a name the executor doesn't have (a write tool, names with a channel marker or suffix) is unknown_tool and never run", async () => {
    const exec = executor();
    const names = ["create_note", "list_notes<|channel|>commentary", "read_note_section.json"];
    const { requests, events, result } = await loop(
      (b, n) =>
        n === 1 ? [c({ tool_calls: names.map((name, i) => ({ index: i, id: `w${i}`, type: "function", function: { name, arguments: "{}" } })) }), c({}, "tool_calls")] : textReply("ok"),
      { executor: exec },
    );
    expect(exec.run).not.toHaveBeenCalled();
    expect(requests[1]!.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content as string).code)).toEqual(["unknown_tool", "unknown_tool", "unknown_tool"]);
    expect(events).toContainEqual({ type: "tool", step: 1, display: { kind: "failed", reason: "unknown_tool" } });
    expect(result.toolCounts).toEqual({ unknown: 3 });
  });

  it("arguments that aren't JSON → invalid_arguments, not run", async () => {
    const exec = executor();
    await loop((b, n) => (n === 1 ? [c({ tool_calls: [{ index: 0, id: "m", type: "function", function: { name: "list_notes", arguments: '{"limit":' } }] }), c({}, "tool_calls")] : textReply("ok")), { executor: exec });
    expect(exec.run).not.toHaveBeenCalled();
  });

  it("calls after maxToolCalls (in the same response) are budget_exhausted and not run; the next step is the closing step, once", async () => {
    const exec = executor();
    const three = [c({ tool_calls: [0, 1, 2].map(i => ({ index: i, id: `k${i}`, type: "function", function: { name: "list_notes", arguments: "{}" } })) }), c({}, "tool_calls")];
    const { requests, result } = await loop((b, n) => (n === 1 ? three : textReply("ok")), { executor: exec, limits: { ...LIMITS, maxToolCalls: 2 } });
    expect(exec.run).toHaveBeenCalledTimes(2);
    expect(JSON.parse(requests[1]!.messages.filter(m => m.role === "tool")[2]!.content as string).code).toBe("budget_exhausted");
    expect(requests[1]!.tool_choice).toBe("none");
    expect(closingCount(requests[1]!)).toBe(1);
    expect(result.status).toBe("complete");
  });

  it("an executor budget_exhausted makes the rest of that response budget_exhausted without running, then the closing step", async () => {
    const exec = executor(async () => ({ kind: "budget_exhausted" }));
    const two = [c({ tool_calls: [0, 1].map(i => ({ index: i, id: `k${i}`, type: "function", function: { name: "list_notes", arguments: "{}" } })) }), c({}, "tool_calls")];
    const { requests } = await loop((b, n) => (n === 1 ? two : textReply("ok")), { executor: exec });
    expect(exec.run).toHaveBeenCalledTimes(1);
    expect(requests[1]!.tool_choice).toBe("none");
    expect(closingCount(requests[1]!)).toBe(1);
  });

  it("step cap and budget_exhausted on the same step still add CLOSING_MESSAGE once", async () => {
    const exec = executor(async () => ({ kind: "budget_exhausted" }));
    const { requests } = await loop((b, n) => (n === 1 ? callReply("list_notes", {}) : textReply("ok")), { executor: exec, limits: { ...LIMITS, maxSteps: 2 } });
    expect(closingCount(requests[1]!)).toBe(1);
  });

  it("a tool call on the closing step that followed budget_exhausted ends step_limit, not empty_answer, and isn't run", async () => {
    const exec = executor(async () => ({ kind: "budget_exhausted" }));
    const { result, requests } = await loop(() => [c({ content: "partial" }), ...callReply("list_notes", {})], { executor: exec, limits: { ...LIMITS, maxSteps: 8 } });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.tool_choice).toBe("none");
    expect(result).toMatchObject({ status: "stopped", code: "step_limit", answer: "partial" });
    expect(exec.run).toHaveBeenCalledTimes(1);
  });

  it("results sent never exceed toolResultChars: preloaded chars count, and content longer than `remaining` is budget_exhausted", async () => {
    const seen: number[] = [];
    const exec = executor(async (_n, _a, budget) => {
      seen.push(budget.chars);
      return ok("x".repeat(600));
    });
    const { result } = await loop((b, n) => (n <= 3 ? callReply("list_notes", {}) : textReply("ok")), { executor: exec, preloadedToolChars: 400, limits: { ...LIMITS, toolResultChars: 1_500, maxSteps: 6 } });
    expect(seen).toEqual([1_100, 500]);
    expect(result.toolChars).toBe(1_000);
  });

  it("with 1 000 000 characters allowed, a result of 999 000 is sent whole", async () => {
    const content = "x".repeat(999_000);
    const { result, requests } = await loop((b, n) => (n === 1 ? callReply("list_notes", {}) : textReply("ok")), { executor: executor(async () => ok(content)), limits: { ...LIMITS, toolResultChars: 1_000_000 } });
    expect(requests[1]!.messages.find(m => m.role === "tool")!.content === content).toBe(true);
    expect(result.status).toBe("complete");
  });

  it("an executor that throws ends internal, with the thrown value in internalError and no upstreamFailure", async () => {
    const thrown = new Error("db down");
    const exec = executor(async () => {
      throw thrown;
    });
    const { result } = await loop((b, n) => (n === 1 ? callReply("list_notes", {}) : textReply("ok")), { executor: exec });
    expect(result).toMatchObject({ status: "error", code: "internal", answer: "" });
    expect(result.internalError).toBe(thrown);
    expect(result.upstreamFailure).toBeUndefined();
  });

  it("refusals from the executor are sent but not counted", async () => {
    const exec = executor(async () => ({ kind: "refused", content: '{"code":"not_found","message":"No note with that id."}', display: { kind: "failed", reason: "not_found" } }));
    const { result } = await loop((b, n) => (n === 1 ? callReply("read_note_outline", { note_id: "x" }) : textReply("ok")), { executor: exec });
    expect(result.toolChars).toBe(0);
  });

  it("an outcome that reports several reads (sections) uses them from the per-question count", async () => {
    const seen: number[] = [];
    const exec = executor(async (_n, _a, budget) => {
      seen.push(budget.calls);
      return ok("{}", { calls: 3 });
    });
    const { result } = await loop((b, n) => (n <= 2 ? callReply("read_note_section", {}) : textReply("ok")), { executor: exec, limits: { ...LIMITS, maxToolCalls: 5 } });
    expect(seen).toEqual([5, 2]);
    expect(result.toolCalls).toBe(6);
  });

  it("a refused outcome that reports several reads (sections not found) still uses them from the per-question count", async () => {
    const seen: number[] = [];
    const exec = executor(async (_n, _a, budget) => {
      seen.push(budget.calls);
      return { kind: "refused", content: '{"sections":[]}', display: { kind: "failed", reason: "section_not_found" }, calls: 3 };
    });
    const { result } = await loop((b, n) => (n <= 2 ? callReply("read_note_section", {}) : textReply("ok")), { executor: exec, limits: { ...LIMITS, maxToolCalls: 5 } });
    expect(seen).toEqual([5, 2]);
    expect(result.toolCalls).toBe(6);
  });

  it("a result exactly as long as the characters left is sent, and the next step still has tools", async () => {
    const exec = executor(async () => ok("x".repeat(1_100)));
    const { result, requests } = await loop((b, n) => (n === 1 ? callReply("list_notes", {}) : textReply("ok")), { executor: exec, preloadedToolChars: 400, limits: { ...LIMITS, toolResultChars: 1_500 } });
    expect(result).toMatchObject({ status: "complete", toolChars: 1_500 });
    expect(requests[1]!.tools).toHaveLength(NAMES.length);
  });

  it("sources are the distinct sourceNoteIds of successful reads, in order", async () => {
    let i = 0;
    const exec = executor(async () => ok("{}", { sourceNoteId: ["n1", "n2", "n1"][i++] }));
    const { result } = await loop((b, n) => (n <= 3 ? callReply("read_note_outline", {}) : textReply("ok")), { executor: exec, limits: { ...LIMITS, maxSteps: 6 } });
    expect(result.sourceNoteIds).toEqual(["n1", "n2"]);
  });

  it("chargeStep is asked before every step after the first; false → error too_many_requests", async () => {
    let asked = 0;
    const { result, requests } = await loop(() => callReply("list_notes", {}), { chargeStep: () => ++asked < 2 });
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({ status: "error", code: "too_many_requests" });
  });

  it("history goes between the system prompt and this question", async () => {
    const { requests } = await loop(() => textReply("ok"), {
      history: [
        { role: "user", content: "earlier" },
        { role: "assistant", content: "before" },
      ],
    });
    expect(requests[0]!.messages.map(m => [m.role, m.content])).toEqual([
      ["system", "sys"],
      ["user", "earlier"],
      ["assistant", "before"],
      ["user", "question"],
    ]);
  });
});

describe("runChatLoop: time limits, abort and upstream errors", () => {
  const opening = (res: ServerResponse, text?: string) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (text !== undefined) res.write(`data: ${JSON.stringify(c({ content: text }))}\n\n`);
  };
  const callStart = () => `data: ${JSON.stringify(callReply("list_notes", {})[0])}\n\n`;

  it("stall: no bytes for idleMs → stopped idle_timeout; text streamed before the stall is kept", async () => {
    const up = await startFakeUpstream((_b, res) => opening(res, "half"));
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, idleMs: 200, timeoutMs: 5_000 } }));
    expect(result).toMatchObject({ status: "stopped", code: "idle_timeout", answer: "half" });
  });

  it("a stall after only whitespace stores an empty answer and sends no delta", async () => {
    const events: unknown[] = [];
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(c({ content: "\n\n" }))}\n\n`);
    });
    const result = await runChatLoop(base(up.baseUrl, { emit: e => events.push(e), limits: { ...LIMITS, idleMs: 200, timeoutMs: 5_000 } }));
    expect(result).toMatchObject({ status: "stopped", code: "idle_timeout", answer: "" });
    expect(events.filter(e => !isActivity(e))).toEqual([]);
  });

  it("a stall after a tool call has started → idle_timeout with an empty answer, the tool not run", async () => {
    const exec = executor();
    const up = await startFakeUpstream((_b, res) => {
      opening(res, "Let me look.");
      res.write(callStart());
    });
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, limits: { ...LIMITS, idleMs: 200, timeoutMs: 5_000 } }));
    expect(result).toMatchObject({ status: "stopped", code: "idle_timeout", answer: "" });
    expect(exec.run).not.toHaveBeenCalled();
    expect(up.requests).toHaveLength(1);
  });

  it("idle longer than the total time: the total time bounds idle too", async () => {
    const up = await startFakeUpstream((_b, res) => opening(res));
    const t0 = Date.now();
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, idleMs: 5_000, timeoutMs: 300 } }));
    expect(result.code).toBe("time_limit");
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("trickle: bytes keep coming but the total time runs out → time_limit with the text so far", async () => {
    const up = await startFakeUpstream((_b, res) => {
      opening(res);
      const t = setInterval(() => {
        if (!res.destroyed) res.write(`data: ${JSON.stringify(c({ content: "." }))}\n\n`);
      }, 50);
      res.on("close", () => clearInterval(t));
    });
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, idleMs: 1_000, timeoutMs: 400 } }));
    expect(result).toMatchObject({ status: "stopped", code: "time_limit" });
    expect(result.answer).toMatch(/^\.+$/);
  });

  // Lines 40 ms apart against a 500 ms idle limit, for about 1 s in all: only a single gap stretched past 500 ms would end the step as idle.
  const spaced = (res: ServerResponse, piece: (i: number) => unknown, then: unknown[]) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    let i = 0;
    const t = setInterval(() => {
      if (res.destroyed) return clearInterval(t);
      if (i < 25) return void res.write(`data: ${JSON.stringify(piece(i++))}\n\n`);
      clearInterval(t);
      for (const e of then) res.write(`data: ${JSON.stringify(e)}\n\n`);
      res.end("data: [DONE]\n\n");
    }, 40);
    res.on("close", () => clearInterval(t));
  };

  it("a step that streams only reasoning for longer than idleMs, each line sooner than idleMs, is not idle", async () => {
    const up = await startFakeUpstream((_b, res) => spaced(res, () => c({ reasoning_content: "." }), textReply("done")));
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, idleMs: 500, timeoutMs: 120_000 } }));
    expect(result).toMatchObject({ status: "complete", answer: "done" });
  }, 150_000);

  it("a step that streams only tool-call argument pieces for longer than idleMs, each sooner than idleMs, is not idle", async () => {
    const exec = executor();
    const args = '{"query":"' + "q".repeat(13) + '"}';
    const piece = (i: number) =>
      c({ tool_calls: [i === 0 ? { index: 0, id: "call_1", type: "function", function: { name: "search_notes", arguments: args[0] } } : { index: 0, function: { arguments: args[i] } }] });
    const up = await startFakeUpstream((_b, res, n) => (n === 1 ? spaced(res, piece, [c({}, "tool_calls")]) : writeSse(res, textReply("done"))));
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, limits: { ...LIMITS, idleMs: 500, timeoutMs: 120_000 } }));
    expect(args).toHaveLength(25);
    expect(exec.run).toHaveBeenCalledWith("search_notes", { query: "q".repeat(13) }, expect.anything(), expect.anything());
    expect(result).toMatchObject({ status: "complete", answer: "done" });
  }, 150_000);

  it("a tool that runs longer than idleMs is not idle: the idle timer covers the model request only", async () => {
    const exec = executor(() => new Promise(resolve => setTimeout(() => resolve(ok()), 900)));
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("list_notes", {}) : textReply("done")));
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, limits: { ...LIMITS, idleMs: 400, timeoutMs: 5_000 } }));
    expect(result).toMatchObject({ status: "complete", answer: "done", steps: 2 });
  });

  it("time_limit during the re-send: the total time keeps running across it", async () => {
    const up = await startFakeUpstream((_b, res, n) => (n === 1 ? writeSse(res, emptyReply()) : opening(res)));
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, idleMs: 5_000, timeoutMs: 400 } }));
    expect(up.requests).toHaveLength(2);
    expect(up.raw[1]).toBe(up.raw[0]);
    expect(result).toMatchObject({ status: "stopped", code: "time_limit", answer: "", steps: 2 });
  });

  // Each reasoning line stays under the 1 MiB line cap; three of them pass 2 MiB but not the reader's 4 MiB default, so the cap must come from the limit.
  const reasoningLines = (res: ServerResponse) => {
    for (let i = 0; i < 3; i++) res.write(`data: ${JSON.stringify(c({ reasoning_content: "r".repeat(1_000_000) }))}\n\n`);
    res.end("data: [DONE]\n\n");
  };

  it("a step's response over responseBytes after answer text → stopped upstream_length with the text written so far; no further request", async () => {
    const up = await startFakeUpstream((_b, res) => {
      opening(res, "kept");
      setTimeout(() => reasoningLines(res), 50);
    });
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, responseBytes: 2_097_152 } }));
    expect(result).toMatchObject({ status: "stopped", code: "upstream_length", answer: "kept" });
    expect(up.requests).toHaveLength(1);
  });

  it("a step's response over responseBytes with only reasoning and blank text → error upstream_error, empty answer", async () => {
    const up = await startFakeUpstream((_b, res) => {
      opening(res, " ");
      setTimeout(() => reasoningLines(res), 50);
    });
    const result = await runChatLoop(base(up.baseUrl, { limits: { ...LIMITS, responseBytes: 2_097_152 } }));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
    expect(up.requests).toHaveLength(1);
  });

  it("a step's response over responseBytes after text and then a tool-call start → error upstream_error, empty answer, the tool not run", async () => {
    const exec = executor();
    const up = await startFakeUpstream((_b, res) => {
      opening(res, "Let me look.");
      res.write(callStart());
      setTimeout(() => reasoningLines(res), 50);
    });
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, limits: { ...LIMITS, responseBytes: 2_097_152 } }));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
    expect(exec.run).not.toHaveBeenCalled();
    expect(up.requests).toHaveLength(1);
  });

  it("a step's response over responseBytes after a tool-call start and no text → error upstream_error, the tool not run", async () => {
    const exec = executor();
    const up = await startFakeUpstream((_b, res) => {
      opening(res);
      res.write(callStart());
      setTimeout(() => reasoningLines(res), 50);
    });
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, limits: { ...LIMITS, responseBytes: 2_097_152 } }));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
    expect(exec.run).not.toHaveBeenCalled();
    expect(up.requests).toHaveLength(1);
  });

  it("a line longer than the line cap → upstream_error", async () => {
    const up = await startFakeUpstream((_b, res) => {
      opening(res);
      res.write(`data: ${JSON.stringify(c({ content: "x".repeat(1_100_000) }))}`);
    });
    const result = await runChatLoop(base(up.baseUrl));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
  });

  it("client abort while a tool runs: no further upstream request, the result is dropped, the stored answer is empty", async () => {
    const client = new AbortController();
    let release!: () => void;
    const exec = executor(
      () =>
        new Promise<ChatToolOutcome>(resolve => {
          release = () => resolve(ok("late", { sourceNoteId: "n1" }));
          client.abort();
        }),
    );
    const events: unknown[] = [];
    const up = await startFakeUpstream((_b, res) => writeSse(res, callReply("list_notes", {})));
    const running = runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, emit: e => events.push(e) }));
    await vi.waitFor(() => expect(exec.run).toHaveBeenCalledTimes(1));
    release();
    expect(await running).toMatchObject({ status: "stopped", code: "aborted", answer: "", toolChars: 0, sourceNoteIds: [] });
    expect(events.filter(e => !isActivity(e))).toEqual([]);
    expect(up.requests).toHaveLength(1);
  });

  it("client abort while a tool runs whose result is over the budget: still no tool event", async () => {
    const client = new AbortController();
    const exec = executor(async () => {
      client.abort();
      return ok("x".repeat(LIMITS.toolResultChars + 1));
    });
    const events: unknown[] = [];
    const up = await startFakeUpstream((_b, res) => writeSse(res, callReply("list_notes", {})));
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, emit: e => events.push(e) }));
    expect(result).toMatchObject({ status: "stopped", code: "aborted", answer: "" });
    expect(events.filter(e => (e as { type: string }).type === "tool")).toEqual([]);
    expect(up.requests).toHaveLength(1);
  });

  it("client abort right after a tool result is sent: no further tool or request, the stored answer is empty", async () => {
    const client = new AbortController();
    const exec = executor();
    const two = [c({ tool_calls: [0, 1].map(i => ({ index: i, id: `k${i}`, type: "function", function: { name: "list_notes", arguments: "{}" } })) }), c({}, "tool_calls")];
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? two : textReply("x")));
    const emit = (e: { type: string }) => {
      if (e.type === "tool") client.abort();
    };
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, emit }));
    expect(result).toMatchObject({ status: "stopped", code: "aborted", answer: "", steps: 1 });
    expect(exec.run).toHaveBeenCalledTimes(1);
    expect(up.requests).toHaveLength(1);
  });

  it("client abort while text streams: no further request, the streamed text is kept", async () => {
    const client = new AbortController();
    const up = await startFakeUpstream((_b, res) => opening(res, "so far"));
    const emit = (e: { type: string }) => {
      if (e.type === "delta") client.abort();
    };
    const result = await runChatLoop(base(up.baseUrl, { signal: client.signal, emit }));
    expect(result).toMatchObject({ status: "stopped", code: "aborted", answer: "so far" });
    expect(up.requests).toHaveLength(1);
  });

  it.each([
    ["at the step cap", (n: number) => (n === 1 ? callReply("list_notes", {}) : null), () => ({ limits: { ...LIMITS, maxSteps: 2 } })],
    ["after budget_exhausted", (n: number) => (n === 1 ? callReply("list_notes", {}) : null), () => ({ executor: executor(async () => ({ kind: "budget_exhausted" as const })) })],
    ["after an empty step that isn't re-sent", (n: number) => (n <= 2 ? emptyReply() : null), () => ({})],
  ] as const)("client abort while the closing step streams text (%s): the streamed text is kept", async (_name, reply, over) => {
    const client = new AbortController();
    const up = await startFakeUpstream((_b, res, n) => {
      const r = reply(n);
      if (r) return writeSse(res, r);
      writeSse(res, [c({ content: "partial" })], { done: false, keepOpen: true });
    });
    const emit = (e: { type: string }) => {
      if (e.type === "delta") client.abort();
    };
    const result = await runChatLoop(base(up.baseUrl, { ...over(), signal: client.signal, emit }));
    expect(up.requests[up.requests.length - 1]!.tool_choice).toBe("none");
    expect(result).toMatchObject({ status: "stopped", code: "aborted", answer: "partial" });
  });

  it("client abort after a tool call has started in the step: the stored answer is empty, the tool not run", async () => {
    const client = new AbortController();
    const exec = executor();
    const up = await startFakeUpstream((_b, res) => {
      opening(res);
      res.write(callStart());
      res.write(`data: ${JSON.stringify(c({ content: "text after the call" }))}\n\n`);
    });
    const emit = (e: { type: string }) => {
      if (e.type === "delta") client.abort();
    };
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, emit }));
    expect(result).toMatchObject({ status: "stopped", code: "aborted", answer: "" });
    expect(exec.run).not.toHaveBeenCalled();
    expect(up.requests).toHaveLength(1);
  });

  it("answer_limit keeps the step's text even after a tool call has started in it", async () => {
    const exec = executor();
    const up = await startFakeUpstream((_b, res) => {
      opening(res, "a".repeat(900));
      res.write(callStart());
      res.write(`data: ${JSON.stringify(c({ content: "b".repeat(300) }))}\n\n`);
    });
    const result = await runChatLoop(base(up.baseUrl, { executor: exec }));
    expect(result).toMatchObject({ status: "stopped", code: "answer_limit", answer: "a".repeat(900) + "b".repeat(100) });
    expect(exec.run).not.toHaveBeenCalled();
  });

  it("an already-aborted signal sends nothing", async () => {
    const client = new AbortController();
    client.abort();
    const up = await startFakeUpstream((_b, res) => writeSse(res, textReply("x")));
    expect(await runChatLoop(base(up.baseUrl, { signal: client.signal }))).toMatchObject({ status: "stopped", code: "aborted", answer: "", steps: 0 });
    expect(up.requests).toHaveLength(0);
  });

  it("the connection closing mid-stream is upstream_error", async () => {
    const up = await startFakeUpstream((_b, res) => {
      opening(res, "x");
      setTimeout(() => res.socket?.destroy(), 30);
    });
    const result = await runChatLoop(base(up.baseUrl));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
    expect(result.upstreamFailure).toMatchObject({ status: undefined, bodyLength: undefined });
    expect(result.upstreamFailure!.error).toBeInstanceOf(Error);
  });

  it("a 400 on the first step (a model without tool support) → upstream_error; upstreamFailure has the request size and the body length, not the body", async () => {
    const body = '{"error":{"message":"tools not supported"}}';
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(400);
      res.end(body);
    });
    const result = await runChatLoop(base(up.baseUrl));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
    expect(result.upstreamFailure).toMatchObject({ status: 400, bodyLength: body.length });
    expect(result.upstreamFailure!.requestChars).toBe(up.raw[0]!.length);
  });

  it("upstreamFailure has exactly the failing step's request size, the status, the truncated body's length and the raw error; the body itself is not in the result", async () => {
    const secret = "NOTE-TEXT-ECHO ".repeat(400);
    const up = await startFakeUpstream((_b, res, n) => {
      if (n === 1) return writeSse(res, callReply("list_notes", {}));
      res.writeHead(500);
      res.end(secret);
    });
    const result = await runChatLoop(base(up.baseUrl));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "", steps: 2 });
    const f = result.upstreamFailure!;
    expect(Object.keys(f).sort()).toEqual(["bodyLength", "error", "requestChars", "status"]);
    expect(f.requestChars).toBe(up.raw[1]!.length);
    expect(f.requestChars).not.toBe(up.raw[0]!.length);
    expect(f.status).toBe(500);
    expect(f.bodyLength).toBe(2_048 + "...(truncated)".length);
    expect(f.error).toBeInstanceOf(UpstreamError);
    expect(JSON.stringify({ ...result, upstreamFailure: { ...f, error: undefined } })).not.toContain("NOTE-TEXT-ECHO");
  });

  describe("an error object inside a 200 stream", () => {
    const ERR = { error: { message: "rate limited", type: "rate_limit_error", code: "429" } };
    const run = async (events: unknown[]) => {
      const up = await startFakeUpstream((_b, res) => writeSse(res, events, { done: false }));
      const sent: unknown[] = [];
      const input = base(up.baseUrl, { emit: e => sent.push(e) });
      const result = await runChatLoop(input);
      return { result, up, sent: sent.filter(e => !isActivity(e)), exec: input.executor as MockExecutor };
    };
    const expectUpstreamError = ({ result, up }: Awaited<ReturnType<typeof run>>) => {
      expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "", steps: 1 });
      expect(result.upstreamFailure).toMatchObject({ status: 200, bodyLength: JSON.stringify(ERR).length });
      expect(result.upstreamFailure!.requestChars).toBe(up.raw[0]!.length);
      expect(result.upstreamFailure!.error).toBeInstanceOf(UpstreamError);
      expect(up.requests).toHaveLength(1);
      expect(JSON.stringify({ ...result, upstreamFailure: { ...result.upstreamFailure, error: undefined } })).not.toContain("rate limited");
    };

    it("as the first line → upstream_error with an empty answer, no re-send and no event", async () => {
      const r = await run([ERR]);
      expectUpstreamError(r);
      expect(r.sent).toEqual([]);
    });

    it("after some text → the same; the streamed delta is the only event and the stored answer is empty", async () => {
      const r = await run([c({ content: "partial" }), ERR]);
      expectUpstreamError(r);
      expect(r.sent).toEqual([{ type: "delta", step: 1, text: "partial" }]);
      expect(JSON.stringify(r.sent)).not.toContain("rate limited");
    });

    it("after a whole tool call with no finish reason → the same; the call is not run and no tool event is sent", async () => {
      const r = await run([c({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: "list_notes", arguments: "{}" } }] }), ERR]);
      expectUpstreamError(r);
      expect(r.exec.run).not.toHaveBeenCalled();
      expect(r.sent.filter(e => (e as { type: string }).type === "tool")).toEqual([]);
    });

    it("a long error line counts in bodyLength after the cut, as an HTTP error body does", async () => {
      const { result } = await run([{ error: { message: "x".repeat(3_000) } }]);
      expect(result.upstreamFailure).toMatchObject({ status: 200, bodyLength: 2_048 + "...(truncated)".length });
    });

    it("an error object in a chunk that also has a choice with finish reason \"error\" (a documented gateway behaviour) → the same upstream_error; that finish reason is not used", async () => {
      const doc = { id: "chunk-1", object: "chat.completion.chunk", created: 1, model: "m", error: { code: 429, message: "Rate limit exceeded" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] };
      const up = await startFakeUpstream((_b, res) => writeSse(res, [c({ content: "partial" }), doc]));
      const sent: unknown[] = [];
      const result = await runChatLoop(base(up.baseUrl, { emit: e => sent.push(e) }));
      expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
      expect(result.upstreamFailure).toMatchObject({ status: 200, bodyLength: JSON.stringify(doc).length });
      expect(up.requests).toHaveLength(1);
      expect(sent.filter(e => !isActivity(e))).toEqual([{ type: "delta", step: 1, text: "partial" }]);
      expect(JSON.stringify({ ...result, upstreamFailure: { ...result.upstreamFailure, error: undefined } })).not.toContain("Rate limit exceeded");
    });

    it("a line whose error is null and that has no choices is skipped", async () => {
      const up = await startFakeUpstream((_b, res) => writeSse(res, [{ error: null }, c({ content: "ok" }, "stop")]));
      expect(await runChatLoop(base(up.baseUrl))).toMatchObject({ status: "complete", answer: "ok" });
    });

    it("a chunk with choices and an error key set to null is a normal chunk", async () => {
      const up = await startFakeUpstream((_b, res) => writeSse(res, [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], error: null }]));
      const result = await runChatLoop(base(up.baseUrl));
      expect(result).toMatchObject({ status: "complete", answer: "ok" });
      expect(result.upstreamFailure).toBeUndefined();
    });
  });

  it("a refused connection → upstream_error with no status and no body length", async () => {
    const closed = await new Promise<string>(resolve => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as AddressInfo).port;
        s.close(() => resolve(`http://127.0.0.1:${port}/v1`));
      });
    });
    const result = await runChatLoop(base(closed));
    expect(result).toMatchObject({ status: "error", code: "upstream_error", answer: "" });
    expect(result.upstreamFailure).toMatchObject({ status: undefined, bodyLength: undefined });
    expect(result.upstreamFailure!.requestChars).toBeGreaterThan(0);
  });

  it.each([
    [401, false, "provider_unavailable"],
    [403, false, "provider_unavailable"],
    [401, true, "upstream_error"],
    [403, true, "upstream_error"],
    [400, false, "upstream_error"],
    [500, false, "upstream_error"],
  ] as const)("%i with stored key %s → %s", async (status, hasStoredKey, code) => {
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(status);
      res.end();
    });
    const result = await runChatLoop(base(up.baseUrl, { upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey } }));
    expect(result).toMatchObject({ status: "error", code, answer: "" });
    expect(result.upstreamFailure).toMatchObject({ status });
  });
});

describe("runChatLoop: failures of our own, and what a stop leaves behind", () => {
  it("emit throwing while text streams (the client is gone) → internal with internalError, no upstreamFailure", async () => {
    const gone = new Error("client gone");
    const up = await startFakeUpstream((_b, res) => writeSse(res, textReply("x")));
    const result = await runChatLoop(
      base(up.baseUrl, {
        emit: () => {
          throw gone;
        },
      }),
    );
    expect(result).toMatchObject({ status: "error", code: "internal", answer: "" });
    expect(result.internalError).toBe(gone);
    expect(result.upstreamFailure).toBeUndefined();
  });

  it("emit throwing on a tool event → internal with internalError, no upstreamFailure, no next request", async () => {
    const gone = new Error("client gone");
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("list_notes", {}) : textReply("x")));
    const emit = (e: { type: string }) => {
      if (e.type === "tool") throw gone;
    };
    const result = await runChatLoop(base(up.baseUrl, { emit }));
    expect(result).toMatchObject({ status: "error", code: "internal", answer: "" });
    expect(result.internalError).toBe(gone);
    expect(result.upstreamFailure).toBeUndefined();
    expect(up.requests).toHaveLength(1);
  });

  it.each([
    ["aborted", {}],
    ["time_limit", { timeoutMs: 300 }],
  ] as const)("an executor that honours the signal by throwing ends %s, not internal", async (code, limits) => {
    const client = new AbortController();
    const exec = executor(
      (_n, _a, _b, signal) =>
        new Promise<ChatToolOutcome>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("query cancelled")), { once: true });
          if (code === "aborted") client.abort();
        }),
    );
    const up = await startFakeUpstream((_b, res) => writeSse(res, callReply("list_notes", {})));
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, limits: { ...LIMITS, ...limits } }));
    expect(result).toMatchObject({ status: "stopped", code, answer: "" });
    expect(result.internalError).toBeUndefined();
    expect(up.requests).toHaveLength(1);
  });

  it.each([
    ["delta", (n: number) => (n === 1 ? textReply("x") : textReply("y"))],
    ["tool", (n: number) => (n === 1 ? callReply("list_notes", {}) : textReply("y"))],
  ] as const)("emit throwing on a %s event after the client's abort ends aborted, not internal", async (type, reply) => {
    const client = new AbortController();
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, reply(n)));
    const emit = (e: { type: string }) => {
      if (e.type !== type) return;
      client.abort();
      throw new Error("write after close");
    };
    const result = await runChatLoop(base(up.baseUrl, { signal: client.signal, emit }));
    expect(result).toMatchObject({ status: "stopped", code: "aborted" });
    expect(result.internalError).toBeUndefined();
    expect(up.requests).toHaveLength(1);
  });

  // Step 1 calls a tool, which keeps its signal; step 2 then ends the question the given way.
  it.each([
    ["aborted", (res: ServerResponse) => writeSse(res, textReply("x"), { done: false, keepOpen: true }), {}],
    ["time_limit", (res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write(`data: ${JSON.stringify(c({ reasoning_content: "." }))}\n\n`)), 30);
    }, { timeoutMs: 400 }],
    ["idle_timeout", (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders(), { idleMs: 400 }],
    ["answer_limit", (res: ServerResponse) => writeSse(res, textReply("z".repeat(1_200))), {}],
  ] as const)("%s: the stop aborts the signal the executor was given", async (code, step2, limits) => {
    const client = new AbortController();
    let given: AbortSignal | undefined;
    const exec = executor(async (_n, _a, _b, signal) => {
      given = signal;
      return ok();
    });
    const up = await startFakeUpstream((_b, res, n) => (n === 1 ? writeSse(res, callReply("list_notes", {})) : step2(res)));
    const emit = (e: { type: string }) => {
      if (code === "aborted" && e.type === "delta") client.abort();
    };
    const result = await runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, emit, limits: { ...LIMITS, ...limits } }));
    expect(result.code).toBe(code);
    expect(given!.aborted).toBe(true);
  });

  it("a question that completes leaves the executor's signal un-aborted", async () => {
    let given: AbortSignal | undefined;
    const exec = executor(async (_n, _a, _b, signal) => {
      given = signal;
      return ok();
    });
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("list_notes", {}) : textReply("x")));
    expect((await runChatLoop(base(up.baseUrl, { executor: exec }))).status).toBe("complete");
    expect(given!.aborted).toBe(false);
  });

  it("an executor that ignores the signal holds the question until it returns; its late result is then dropped, and a client abort meanwhile doesn't replace the first stop", async () => {
    const client = new AbortController();
    let given: AbortSignal | undefined;
    let release!: () => void;
    const exec = executor(
      (_n, _a, _b, signal) =>
        new Promise<ChatToolOutcome>(resolve => {
          given = signal;
          release = () => resolve(ok("late", { sourceNoteId: "n1" }));
        }),
    );
    const events: unknown[] = [];
    const up = await startFakeUpstream((_b, res) => writeSse(res, callReply("list_notes", {})));
    let settled = false;
    const running = runChatLoop(base(up.baseUrl, { executor: exec, signal: client.signal, emit: e => events.push(e), limits: { ...LIMITS, timeoutMs: 500 } })).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(given?.aborted).toBe(true), { timeout: 5_000 });
    expect(settled).toBe(false);
    client.abort();
    release();
    expect(await running).toMatchObject({ status: "stopped", code: "time_limit", answer: "", toolChars: 0, sourceNoteIds: [] });
    expect(events.filter(e => !isActivity(e))).toEqual([]);
    expect(up.requests).toHaveLength(1);
  });
});

describe("runChatLoop: every exit clears its timers and the caller's abort listener", () => {
  // Odd delays pick out the loop's own two timers among anything else that sets one.
  const T = 9_871;
  const I = 4_937;
  type Case = { handler: (res: ServerResponse, n: number) => void; limits?: Partial<LoopLimits>; over?: (client: AbortController) => Partial<LoopInput>; code?: string; abortFirst?: true };
  const cases: Record<string, Case> = {
    complete: { handler: res => writeSse(res, textReply("x")) },
    "complete after a tool step": { handler: (res, n) => writeSse(res, n === 1 ? callReply("list_notes", {}) : textReply("x")) },
    time_limit: { handler: res => void res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders(), limits: { timeoutMs: 301 }, code: "time_limit" },
    idle_timeout: { handler: res => void res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders(), limits: { idleMs: 151 }, code: "idle_timeout" },
    "aborted while streaming": { handler: res => writeSse(res, textReply("x"), { done: false, keepOpen: true }), over: client => ({ emit: e => void (e.type === "delta" && client.abort()) }), code: "aborted" },
    "aborted while a tool runs": {
      handler: res => writeSse(res, callReply("list_notes", {})),
      over: client => ({
        executor: executor(async () => {
          client.abort();
          return ok();
        }),
      }),
      code: "aborted",
    },
    answer_limit: { handler: res => writeSse(res, textReply("z".repeat(1_200))), code: "answer_limit" },
    upstream_error: {
      handler: res => {
        res.writeHead(500);
        res.end();
      },
      code: "upstream_error",
    },
    internal: {
      handler: res => writeSse(res, callReply("list_notes", {})),
      over: () => ({
        executor: executor(async () => {
          throw new Error("db down");
        }),
      }),
      code: "internal",
    },
    too_many_requests: { handler: (res, n) => writeSse(res, n === 1 ? callReply("list_notes", {}) : textReply("x")), over: () => ({ chargeStep: () => false }), code: "too_many_requests" },
    empty_answer: { handler: res => writeSse(res, emptyReply()), limits: { maxSteps: 1 }, code: "empty_answer" },
    // The one exit that adds no listener and sets its total-time timer only after the stop.
    "aborted before it starts": { handler: res => writeSse(res, textReply("x")), abortFirst: true, code: "aborted" },
  };

  it.each(Object.entries(cases))("%s", async (_name, k) => {
    const limits = { ...LIMITS, timeoutMs: T, idleMs: I, ...k.limits };
    const pending = new Set<unknown>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const tracked = [limits.timeoutMs, Math.min(limits.idleMs, limits.timeoutMs)];
    let made = 0;
    const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      if (ms === undefined || !tracked.includes(ms)) return realSet(fn, ms, ...args);
      made += 1;
      const h: NodeJS.Timeout = realSet(
        (...a: unknown[]) => {
          pending.delete(h);
          fn(...a);
        },
        ms,
        ...args,
      );
      pending.add(h);
      return h;
    }) as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((h?: NodeJS.Timeout | string | number) => {
      pending.delete(h);
      realClear(h);
    }) as typeof clearTimeout);
    onTestFinished(() => {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    });

    const client = new AbortController();
    const during: Array<[number, number]> = [];
    const up = await startFakeUpstream((_b, res, n) => {
      during.push([pending.size, getEventListeners(client.signal, "abort").length]);
      k.handler(res, n);
    });
    if (k.abortFirst) client.abort();
    const result = await runChatLoop(base(up.baseUrl, { signal: client.signal, limits, ...k.over?.(client) }));
    expect(result.code).toBe(k.code);
    if (k.abortFirst) {
      expect(result).toMatchObject({ status: "stopped", steps: 0, toolCalls: 0, answer: "" });
      expect(up.requests).toHaveLength(0);
      expect(made).toBe(1);
    } else {
      expect(during[0]).toEqual([2, 1]);
    }
    expect(pending.size).toBe(0);
    expect(getEventListeners(client.signal, "abort")).toHaveLength(0);
  });
});

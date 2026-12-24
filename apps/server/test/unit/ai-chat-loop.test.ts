import { describe, expect, it, vi } from "vitest";
import { runChatLoop, type ChatLoopInput, type ChatLoopLimits, type ChatToolExecutor, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { CLOSING_MESSAGE, refusalContent, unknownToolMessage } from "../../src/ai/chat/strings.js";
import { c, callReply, emptyReply, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./chat-upstream-fake.js";

const LIMITS: ChatLoopLimits = { maxSteps: 4, timeoutMs: 10_000, idleMs: 5_000, stepTextChars: 1_000, maxToolCalls: 24, toolResultChars: 10_000, responseBytes: 4_194_304 };
const NAMES = ["search_notes", "list_notes", "read_note_outline", "read_note_section", "list_note_references"];
const TOOLS = NAMES.map(name => ({ name, description: "d", parameters: { type: "object", properties: {} } }));
const ok = (content = '{"ok":true}', extra: Partial<Extract<ChatToolOutcome, { kind: "ok" }>> = {}): ChatToolOutcome => ({ kind: "ok", content, display: { kind: "list", count: 0 }, ...extra });

type MockExecutor = ChatToolExecutor & { run: ReturnType<typeof vi.fn> };
function executor(run: ChatToolExecutor["run"] = async () => ok()): MockExecutor {
  return { has: (n: string) => NAMES.includes(n), run: vi.fn(run) } as MockExecutor;
}

function base(baseUrl: string, over: Partial<ChatLoopInput> = {}): ChatLoopInput {
  return {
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
  };
}

async function loop(handler: (body: ChatRequestBody, n: number) => unknown[] | "400", over: Partial<ChatLoopInput> = {}) {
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
  return { result, requests: up.requests, raw: up.raw, events, exec: input.executor as MockExecutor };
}
const lastMessage = (b: ChatRequestBody) => b.messages[b.messages.length - 1];
const closingCount = (b: ChatRequestBody) => b.messages.filter(m => m.role === "user" && m.content === CLOSING_MESSAGE).length;

describe("runChatLoop: steps and the closing step", () => {
  it("no tool call → complete; the answer is the step's text", async () => {
    const { result, requests } = await loop(() => textReply("Answer."));
    expect(result).toMatchObject({ status: "complete", answer: "Answer.", steps: 1 });
    expect(result.code).toBeUndefined();
    expect(requests[0]!.tools).toHaveLength(NAMES.length);
    expect(closingCount(requests[0]!)).toBe(0);
  });

  it("at the step cap the request has no tools and ends with CLOSING_MESSAGE exactly once, and the model answers", async () => {
    const { result, requests } = await loop(b => (b.tools ? callReply("list_notes", {}) : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 3 } });
    expect(requests).toHaveLength(3);
    expect(requests[2]!.tools).toBeUndefined();
    expect(lastMessage(requests[2]!)).toEqual({ role: "user", content: CLOSING_MESSAGE });
    expect(closingCount(requests[2]!)).toBe(1);
    expect(requests.slice(0, 2).every(b => closingCount(b) === 0)).toBe(true);
    expect(result).toMatchObject({ status: "complete", answer: "Done." });
  });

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
    expect(requests[2]!.tools).toBeUndefined();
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
    const { result, requests } = await loop((b, n) => (n === 1 ? emptyReply() : b.tools ? callReply("list_notes", {}) : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 4 } });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tools).toBeUndefined();
    expect(closingCount(requests[3]!)).toBe(1);
    expect(result).toMatchObject({ status: "complete", answer: "Done.", steps: 4 });
  });

  it("empty at step cap − 1: no re-send; the closing step is the cap step and there is no request after it", async () => {
    const { result, requests } = await loop((b, n) => (n <= 2 ? callReply("list_notes", {}) : emptyReply()), { limits: { ...LIMITS, maxSteps: 4 } });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tools).toBeUndefined();
    expect(closingCount(requests[3]!)).toBe(1);
    expect(result.code).toBe("empty_answer");
  });

  it("empty at step cap − 1, then a tool call on the cap step: empty_answer, not step_limit, and the call isn't run", async () => {
    const exec = executor();
    const { result, requests } = await loop((b, n) => (n === 3 ? emptyReply() : callReply("list_notes", {})), { executor: exec, limits: { ...LIMITS, maxSteps: 4 } });
    expect(requests).toHaveLength(4);
    expect(requests[3]!.tools).toBeUndefined();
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
    const { result, requests } = await loop((b, n) => (n === 1 || n === 3 ? emptyReply() : b.tools ? callReply("list_notes", {}) : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 8 } });
    expect(requests).toHaveLength(4);
    expect(requests[1]!.tools).toHaveLength(NAMES.length);
    expect(requests[3]!.tools).toBeUndefined();
    expect(closingCount(requests[3]!)).toBe(1);
    expect(result).toMatchObject({ status: "complete", answer: "Done.", steps: 4 });
  });

  it("no re-send when all reads are used: the next step is the closing step", async () => {
    const { result, requests } = await loop((b, n) => (n === 1 ? callReply("list_notes", {}) : n === 2 ? emptyReply() : textReply("Done.")), { limits: { ...LIMITS, maxSteps: 8, maxToolCalls: 1 } });
    expect(requests).toHaveLength(3);
    expect(requests[1]!.tools).toHaveLength(NAMES.length);
    expect(requests[2]!.tools).toBeUndefined();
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
    expect(requests[1]!.tools).toBeUndefined();
    expect(closingCount(requests[1]!)).toBe(1);
    expect(result.status).toBe("complete");
  });

  it("an executor budget_exhausted makes the rest of that response budget_exhausted without running, then the closing step", async () => {
    const exec = executor(async () => ({ kind: "budget_exhausted" }));
    const two = [c({ tool_calls: [0, 1].map(i => ({ index: i, id: `k${i}`, type: "function", function: { name: "list_notes", arguments: "{}" } })) }), c({}, "tool_calls")];
    const { requests } = await loop((b, n) => (n === 1 ? two : textReply("ok")), { executor: exec });
    expect(exec.run).toHaveBeenCalledTimes(1);
    expect(requests[1]!.tools).toBeUndefined();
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
    expect(requests[1]!.tools).toBeUndefined();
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

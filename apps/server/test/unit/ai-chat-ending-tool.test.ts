import { describe, expect, it, vi } from "vitest";
import { runChatLoop, type ChatEndingTool, type ChatLoopEvent, type ChatLoopInput, type ChatLoopLimits, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { createChatRecorder } from "../../src/ai/chat/record.js";
import { BUDGET_EXHAUSTED_MESSAGE, CLOSING_MESSAGE, CLOSING_WITH_NOTE_TOOL, INVALID_JSON_MESSAGE, refusalContent } from "../../src/ai/chat/strings.js";
import { c, callReply, emptyReply, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./chat-upstream-fake.js";

const LIMITS: ChatLoopLimits = { maxSteps: 4, timeoutMs: 10_000, idleMs: 5_000, stepTextChars: 1_000, maxToolCalls: 24, toolResultChars: 10_000, responseBytes: 4_194_304 };
const TOOLS = [{ name: "list_notes", description: "d", parameters: { type: "object", properties: {} } }];
const REFUSED = refusalContent("empty_content", "nothing there");
const args = (title: string) => ({ title, content: `Text of ${title}` });
const proposed = (title: string) => ({ kind: "note", note: { title, content: `Text of ${title}`, group: null, leftOut: 0 } });
const note = (title: string, id?: string) => callReply("create_note", args(title), id);
const both = (...calls: Array<[name: string, args: unknown]>) => [
  c({ tool_calls: calls.map(([name, a], i) => ({ index: i, id: `k${i}`, type: "function", function: { name, arguments: typeof a === "string" ? a : JSON.stringify(a) } })) }),
  c({}, "tool_calls"),
];

/** Accepts every note but one called "bad". */
function noteTool(prepare?: ChatEndingTool["prepare"]) {
  return {
    def: { name: "create_note", description: "n", parameters: { type: "object", properties: {} } },
    prepare: vi.fn<ChatEndingTool["prepare"]>(prepare ?? (async a => {
      const { title, content } = a as { title: string; content: string };
      return title === "bad" ? { kind: "refused", content: REFUSED } : { kind: "ok", ending: { kind: "note", note: { title, content, group: null, leftOut: 0 } } };
    })),
  };
}

async function ask(handler: (body: ChatRequestBody, n: number) => unknown[] | Promise<unknown[]>, over: Partial<ChatLoopInput> = {}, tool = noteTool()) {
  const up = await startFakeUpstream(async (body, res, n) => writeSse(res, await handler(body, n)));
  const events: ChatLoopEvent[] = [];
  const run = vi.fn(async (): Promise<ChatToolOutcome> => ({ kind: "ok", content: '{"ok":true}', display: { kind: "list", count: 0 }, sourceNoteId: "n1" }));
  const result = await runChatLoop({
    upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
    system: "sys",
    history: [],
    user: "question",
    preloadedToolChars: 0,
    tools: TOOLS,
    endingTools: [tool],
    closingMessage: CLOSING_WITH_NOTE_TOOL,
    executor: { has: n => n === "list_notes", run },
    limits: LIMITS,
    signal: new AbortController().signal,
    chargeStep: () => true,
    emit: e => events.push(e),
    ...over,
  });
  return { result, requests: up.requests, raw: up.raw, run, prepare: tool.prepare, events, states: events.flatMap(e => (e.type === "activity" ? [e.state] : [])), toolEvents: events.filter(e => e.type === "tool") };
}
const offered = (b: ChatRequestBody) => (b.tools ?? []).map(t => t.function.name);
const last = (b: ChatRequestBody) => b.messages.at(-1);
const toolResults = (b: ChatRequestBody) => b.messages.filter(m => m.role === "tool").map(m => m.content);

describe("a tool whose accepted call ends the question", () => {
  it("in an ordinary step: offered after the reads, no further request, and the text before the call is the answer", async () => {
    const r = await ask(() => [c({ content: "Covers May." }), ...note("Plan")]);
    expect(r.requests).toHaveLength(1);
    expect(offered(r.requests[0]!)).toEqual(["list_notes", "create_note"]);
    expect(last(r.requests[0]!)).toEqual({ role: "user", content: "question" });
    expect(r.prepare).toHaveBeenCalledExactlyOnceWith(args("Plan"), expect.any(AbortSignal), LIMITS.toolResultChars, false);
    expect(r.result).toMatchObject({ status: "complete", answer: "Covers May.", steps: 1, ending: proposed("Plan") });
    expect(r.result.code).toBeUndefined();
    expect(r.toolEvents).toEqual([]);
  });

  it.each([["no text", []], ["only blank text", [c({ content: " \n" })]]])("with %s before the call the answer is empty and still complete", async (_name, before) => {
    const { result } = await ask(() => [...before, ...note("Plan")]);
    expect(result).toMatchObject({ status: "complete", answer: "", ending: proposed("Plan") });
  });

  it("isn't a read: it takes none of the reads or characters, and works when both are used up", async () => {
    const r = await ask((_b, n) => (n === 1 ? both(["list_notes", {}], ["list_notes", {}], ["create_note", args("Plan")]) : textReply("x")), { limits: { ...LIMITS, maxToolCalls: 1 } });
    expect(r.requests).toHaveLength(1);
    expect(r.result.ending).toEqual(proposed("Plan"));
    // One read, and one refused for lack of allowance.
    expect(r.result).toMatchObject({ toolCalls: 2, toolCounts: { list_notes: 2 }, toolChars: 11 });
    const alone = await ask(() => note("Plan"));
    expect(alone.result).toMatchObject({ toolCalls: 0, toolCounts: {}, toolChars: 0 });
  });

  it("refused calls take none of the reads either", async () => {
    const r = await ask((_b, n) => (n <= 2 ? note("bad", `k${n}`) : n === 3 ? both(["list_notes", {}]) : note("Plan")), { limits: { ...LIMITS, maxToolCalls: 1 } });
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(r.result).toMatchObject({ toolCalls: 1, ending: proposed("Plan") });
  });

  it("a read and a note in one step: the read runs first and its note is a source", async () => {
    const r = await ask(() => both(["list_notes", {}], ["create_note", args("Plan")]));
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(r.requests).toHaveLength(1);
    expect(r.result).toMatchObject({ sourceNoteIds: ["n1"], ending: proposed("Plan") });
  });

  it("calls after an accepted one don't run: neither a second note nor a read", async () => {
    const r = await ask(() => both(["create_note", args("One")], ["create_note", args("Two")], ["list_notes", {}]));
    expect(r.prepare).toHaveBeenCalledTimes(1);
    expect(r.run).not.toHaveBeenCalled();
    expect(r.result.ending).toEqual(proposed("One"));
  });

  it("a refused note followed by a good one in the same step: the good one is taken", async () => {
    const r = await ask(() => both(["create_note", args("bad")], ["create_note", args("Two")]));
    expect(r.prepare).toHaveBeenCalledTimes(2);
    expect(r.requests).toHaveLength(1);
    expect(r.result.ending).toEqual(proposed("Two"));
  });
});

describe("a refused note", () => {
  it("goes back to the model, which can try again; no tool event is sent and the answer is the later step's text", async () => {
    const r = await ask((_b, n) => (n === 1 ? [c({ content: "First try." }), ...note("bad", "k1")] : [c({ content: "Second try." }), ...note("Plan", "k2")]));
    expect(r.requests).toHaveLength(2);
    expect(r.requests[1]!.messages.slice(-2)).toEqual([
      { role: "assistant", content: null, tool_calls: [{ id: "k1", type: "function", function: { name: "create_note", arguments: JSON.stringify(args("bad")) } }] },
      { role: "tool", tool_call_id: "k1", content: REFUSED },
    ]);
    expect(r.result).toMatchObject({ status: "complete", answer: "Second try.", steps: 2, ending: proposed("Plan") });
    expect(r.toolEvents).toEqual([]);
    expect(r.events.filter(e => e.type === "delta")).toEqual([{ type: "delta", step: 1, text: "First try." }, { type: "delta", step: 2, text: "Second try." }]);
  });

  it("its step's text is kept in the record as a step's text, also when the accepted call comes with none", async () => {
    for (const second of ["Second try.", ""]) {
      const { events, result } = await ask((_b, n) => (n === 1 ? [c({ content: "First try." }), ...note("bad", "k1")] : [c({ content: second }), ...note("Plan", "k2")]));
      const recorder = createChatRecorder();
      for (const e of events) if (e.type === "delta") recorder.delta(e.step, e.text);
      expect(result.answer).toBe(second);
      expect(recorder.finish(result.answer)).toEqual({ rows: [{ step: 1, text: "First try." }] });
    }
  });

  it("the model may answer in text instead", async () => {
    const { result } = await ask((_b, n) => (n === 1 ? note("bad") : textReply("I can't.")));
    expect(result).toMatchObject({ status: "complete", answer: "I can't." });
    expect(result.ending).toBeUndefined();
  });

  it("arguments that aren't JSON are refused without reaching the tool", async () => {
    const r = await ask((_b, n) => (n === 1 ? both(["create_note", '{"title":"Pl']) : note("Plan")));
    expect(toolResults(r.requests[1]!)).toEqual([refusalContent("invalid_arguments", INVALID_JSON_MESSAGE)]);
    expect(r.prepare).toHaveBeenCalledTimes(1);
    expect(r.toolEvents).toEqual([]);
    expect(r.states.slice(0, r.states.lastIndexOf("waiting"))).not.toContain("preparing");
    expect(r.result.ending).toEqual(proposed("Plan"));
  });

  it("arguments the model service cut short end the question as upstream_length, with the text before the call", async () => {
    const r = await ask(() => [c({ content: "Covers May." }), both(["create_note", '{"title":"Pl'])[0], c({}, "length")]);
    expect(r.requests).toHaveLength(1);
    expect(r.prepare).not.toHaveBeenCalled();
    expect(r.result).toMatchObject({ status: "stopped", code: "upstream_length", answer: "Covers May." });
    expect(r.result.ending).toBeUndefined();
  });

  it("a cut read is still refused as before", async () => {
    const r = await ask((_b, n) => (n === 1 ? [both(["list_notes", '{"cur'])[0], c({}, "length")] : textReply("ok")));
    expect(toolResults(r.requests[1]!)).toEqual([refusalContent("invalid_arguments", INVALID_JSON_MESSAGE)]);
    expect(r.result).toMatchObject({ status: "complete", answer: "ok" });
  });

  it("a tool that throws ends the question as internal", async () => {
    const boom = new Error("boom");
    const { result } = await ask(() => note("Plan"), {}, noteTool(async () => Promise.reject(boom)));
    expect(result).toMatchObject({ status: "error", code: "internal", answer: "", internalError: boom });
  });
});

describe("the characters a refusal sends back", () => {
  it("are taken from what is left for reads and for the next refusal, never below zero", async () => {
    const big = refusalContent("edits_refused", "x".repeat(6_000));
    const tool = noteTool(async () => ({ kind: "refused", content: big }));
    const r = await ask((_b, n) => (n === 1 ? note("a", "k1") : n === 2 ? both(["list_notes", {}], ["create_note", args("b")]) : n === 3 ? note("c", "k3") : textReply("ok")), {}, tool);
    expect(tool.prepare.mock.calls.map(c => c[2])).toEqual([10_000, 10_000 - big.length - 11, 0]);
    expect(r.run.mock.calls.map(c => (c as unknown[])[2])).toEqual([{ chars: 10_000 - big.length, calls: 24 }]);
    expect(r.result.toolChars).toBe(3 * big.length + 11);
  });
});

describe("two such tools", () => {
  const notes = [{ noteId: "n1", edits: [], leftOut: 0 }];
  const editTool = (prepare: ChatEndingTool["prepare"]) => ({ def: { name: "edit_notes", description: "e", parameters: { type: "object", properties: {} } }, prepare: vi.fn(prepare) });
  const accepts = () => editTool(async () => ({ kind: "ok", ending: { kind: "edits", notes } }));

  it("both are offered, also in the last step, and the first accepted call is the one that counts", async () => {
    for (const order of [["create_note", "edit_notes"], ["edit_notes", "create_note"]] as const) {
      const note1 = noteTool();
      const edit = accepts();
      const r = await ask(() => both([order[0], args("Plan")], [order[1], args("Plan")]), { endingTools: [note1, edit], limits: { ...LIMITS, maxSteps: 1 } });
      expect(offered(r.requests[0]!)).toEqual(["create_note", "edit_notes"]);
      expect(r.result.ending).toEqual(order[0] === "create_note" ? proposed("Plan") : { kind: "edits", notes });
      expect(note1.prepare.mock.calls.length + edit.prepare.mock.calls.length).toBe(1);
    }
  });

  it("changes refused for the third time in the last step end step_limit with that step's text", async () => {
    const edit = editTool(async () => ({ kind: "refused", content: REFUSED }));
    const r = await ask((_b, n) => [c({ content: `Try ${n}.` }), ...callReply("edit_notes", {}, `k${n}`)], { endingTools: [edit], limits: { ...LIMITS, maxSteps: 3 } });
    expect(edit.prepare.mock.calls.map(call => call[3])).toEqual([false, false, true]);
    expect(r.result).toMatchObject({ status: "stopped", code: "step_limit", answer: "Try 3.", steps: 3 });
    expect(r.result.ending).toBeUndefined();
  });

  it("a call that took more than half of the question's time is told that it may be the last", async () => {
    const edit = accepts();
    const r = await ask(async () => {
      await new Promise(resolve => setTimeout(resolve, 600));
      return callReply("edit_notes", {});
    }, { endingTools: [edit], limits: { ...LIMITS, timeoutMs: 1_000 } });
    expect(edit.prepare.mock.calls.map(call => call[3])).toEqual([true]);
    expect(r.result).toMatchObject({ status: "complete", steps: 1, ending: { kind: "edits", notes } });
  });
});

describe("steps in which nothing more can be read", () => {
  it("the last step offers only the note, with its own closing message", async () => {
    const r = await ask((_b, n) => (n < 3 ? both(["list_notes", {}]) : [c({ content: "Covers May." }), ...note("Plan")]), { limits: { ...LIMITS, maxSteps: 3 } });
    expect(r.requests.map(offered)).toEqual([["list_notes", "create_note"], ["list_notes", "create_note"], ["create_note"]]);
    expect(last(r.requests[2]!)).toEqual({ role: "user", content: CLOSING_WITH_NOTE_TOOL });
    expect(r.result).toMatchObject({ status: "complete", answer: "Covers May.", steps: 3, ending: proposed("Plan") });
  });

  it("after the reads ran out: the same, also for a second try, and the closing message is there once", async () => {
    const r = await ask((_b, n) => (n === 1 ? both(["list_notes", {}], ["list_notes", {}]) : n === 2 ? note("bad", "k2") : note("Plan", "k3")), { limits: { ...LIMITS, maxToolCalls: 1, maxSteps: 8 } });
    expect(toolResults(r.requests[1]!)[1]).toBe(refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE));
    expect(r.requests.map(offered)).toEqual([["list_notes", "create_note"], ["create_note"], ["create_note"]]);
    for (const body of r.requests.slice(1)) {
      expect(last(body)).toEqual({ role: "user", content: CLOSING_WITH_NOTE_TOOL });
      expect(body.messages.filter(m => m.content === CLOSING_WITH_NOTE_TOOL)).toHaveLength(1);
    }
    expect(r.requests[2]!.messages.at(-2)).toEqual({ role: "tool", tool_call_id: "k2", content: REFUSED });
    expect(r.result).toMatchObject({ status: "complete", steps: 3, ending: proposed("Plan") });
  });

  it("a refused note in the last step ends step_limit with that step's text", async () => {
    const r = await ask((_b, n) => (n === 1 ? both(["list_notes", {}]) : [c({ content: "Covers May." }), ...note("bad")]), { limits: { ...LIMITS, maxSteps: 2 } });
    expect(r.requests).toHaveLength(2);
    expect(r.result).toMatchObject({ status: "stopped", code: "step_limit", answer: "Covers May.", steps: 2 });
    expect(r.result.ending).toBeUndefined();
  });

  const NOTE_CALL: [string, unknown] = ["create_note", args("Plan")];
  const READ: [string, unknown] = ["list_notes", {}];

  it.each([["[read, note]", [READ, NOTE_CALL]], ["[note, read]", [NOTE_CALL, READ]]])("%s: the note is taken and the read isn't run", async (_name, calls) => {
    const r = await ask((_b, n) => (n === 1 ? both(READ) : both(...calls)), { limits: { ...LIMITS, maxSteps: 2 } });
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(r.toolEvents).toHaveLength(1);
    expect(r.result).toMatchObject({ status: "complete", toolCalls: 1, ending: proposed("Plan") });
  });

  it("[read] alone isn't run and ends the question as before", async () => {
    const r = await ask((_b, n) => (n === 1 ? both(READ) : [c({ content: "partial" }), ...both(READ)]), { limits: { ...LIMITS, maxSteps: 2 } });
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(r.result).toMatchObject({ status: "stopped", code: "step_limit", answer: "partial" });
    expect(r.result.ending).toBeUndefined();
  });

  it("a read next to a refused note is answered without running, so the next request has a result for every call", async () => {
    const r = await ask((_b, n) => (n === 1 ? both(READ, READ) : n === 2 ? both(READ, ["create_note", args("bad")]) : note("Plan")), { limits: { ...LIMITS, maxToolCalls: 1, maxSteps: 8 } });
    expect(r.run).toHaveBeenCalledTimes(1);
    expect(r.requests[2]!.messages.slice(-3, -1)).toEqual([
      { role: "tool", tool_call_id: "k0", content: refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE) },
      { role: "tool", tool_call_id: "k1", content: REFUSED },
    ]);
    expect(r.result.ending).toEqual(proposed("Plan"));
  });

  it("after empty steps: a note is taken, a read still ends empty_answer", async () => {
    expect((await ask((_b, n) => (n <= 2 ? emptyReply() : note("Plan")))).result.ending).toEqual(proposed("Plan"));
    expect((await ask((_b, n) => (n <= 2 ? emptyReply() : both(["list_notes", {}])))).result).toMatchObject({ status: "error", code: "empty_answer" });
  });
});

describe("a stop", () => {
  it("while the arguments stream: no note, and the tool isn't asked", async () => {
    const client = new AbortController();
    const tool = noteTool();
    const up = await startFakeUpstream((_b, res) => {
      writeSse(res, [c({ content: "Covers May." }), c({ tool_calls: [{ index: 0, id: "k", type: "function", function: { name: "create_note", arguments: '{"title":' } }] })], { done: false, keepOpen: true });
    });
    const result = await runChatLoop({
      upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false }, system: "", history: [], user: "q", preloadedToolChars: 0, tools: [], endingTools: [tool],
      executor: { has: () => false, run: async () => ({ kind: "budget_exhausted" }) }, limits: LIMITS, signal: client.signal, chargeStep: () => true,
      emit: e => {
        if (e.type === "activity" && e.state === "drafting") client.abort();
      },
    });
    expect(result).toMatchObject({ status: "stopped", code: "aborted", answer: "" });
    expect(result.ending).toBeUndefined();
    expect(tool.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["returns the note anyway", async () => ({ kind: "ok", ending: proposed("Plan") }) as never],
    ["throws because of it", async (_a: unknown, signal: AbortSignal) => signal.throwIfAborted() as never],
  ])("while the note is checked, and the tool %s: the stop's end, without a note or another request", async (_name, after) => {
    const client = new AbortController();
    const tool = noteTool(async (a, signal) => {
      client.abort();
      expect(signal.aborted).toBe(true);
      return after(a, signal);
    });
    const r = await ask(() => [c({ content: "Covers May." }), ...note("Plan")], { signal: client.signal }, tool);
    expect(r.requests).toHaveLength(1);
    expect(r.result).toMatchObject({ status: "stopped", code: "aborted", answer: "" });
    expect(r.result.ending).toBeUndefined();
  });
});

describe("what the asker is told meanwhile", () => {
  it("drafting from the call's first piece, preparing before the check", async () => {
    const r = await ask(() => [c({ reasoning_content: "hm" }), ...note("Plan")]);
    expect(r.states).toEqual(["waiting", "thinking", "drafting", "preparing"]);
  });

  it("a read afterwards is told as before", async () => {
    const r = await ask((_b, n) => (n === 1 ? note("bad") : n === 2 ? both(["list_notes", {}]) : textReply("ok")));
    expect(r.states).toEqual(["waiting", "drafting", "preparing", "waiting", "thinking", "reading", "waiting"]);
  });
});

describe("without such a tool", () => {
  it("create_note is an unknown tool, and an empty list changes no byte of any request", async () => {
    const reply = (_b: ChatRequestBody, n: number) => (n === 1 ? note("Plan") : n === 2 ? both(["list_notes", {}]) : textReply("ok"));
    const over = { limits: { ...LIMITS, maxSteps: 3 }, closingMessage: undefined };
    const none = await ask(reply, { ...over, endingTools: undefined });
    const empty = await ask(reply, { ...over, endingTools: [] });
    expect(none.toolEvents[0]).toEqual({ type: "tool", step: 1, display: { kind: "failed", reason: "unknown_tool" } });
    expect(none.raw).toHaveLength(3);
    expect(empty.raw).toEqual(none.raw);
    const tool = { type: "function", function: TOOLS[0] };
    const start = { model: "m", stream: true, messages: [{ role: "system", content: "sys" }, { role: "user", content: "question" }], tools: [tool] };
    expect(none.raw[0]).toBe(JSON.stringify(start));
    expect(none.requests[2]).not.toHaveProperty("tools");
    expect(last(none.requests[2]!)).toEqual({ role: "user", content: CLOSING_MESSAGE });
  });
});

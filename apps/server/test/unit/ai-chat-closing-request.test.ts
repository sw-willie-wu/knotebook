import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatBudget } from "../../src/ai/chat/budget.js";
import { runChatLoop, type ChatEndingTool, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { closingAfterCut, closingAfterUnfinished, CLOSING_MESSAGE } from "../../src/ai/chat/strings.js";
import { loopInput, type LoopInput, type LoopLimits } from "./chat-loop-input.js";
import { c, callReply, emptyReply, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./chat-upstream-fake.js";

const LIMITS: LoopLimits = { maxSteps: 8, timeoutMs: 90_000, idleMs: 60_000, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 4_194_304 };
const TOOLS = ["list_notes", "search_notes"].map(name => ({ name, description: "d", parameters: { type: "object", properties: {} } }));
const TOKENS = chatBudget({ contextTokens: 65_536, fixedChars: 0, limits: { questionChars: 0, historyChars: 0, toolResultChars: 0 } });
const ok: ChatToolOutcome = { kind: "ok", content: '{"ok":true}', display: { kind: "list", count: 0 } };
const noteTool = () => ({
  def: { name: "create_note", description: "n", parameters: { type: "object", properties: {} } },
  prepare: vi.fn<ChatEndingTool["prepare"]>(async () => ({ kind: "ok", ending: { kind: "note", note: { title: "T", content: "x", group: null, leftOut: 0 } } })),
});

// Added to the clock instead of waiting; the loop's own timers keep to real time.
let skew = 0;
beforeEach(() => {
  skew = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + skew);
});
afterEach(() => vi.restoreAllMocks());

type Reply = unknown[] | number | "silent";
async function ask(reply: (b: ChatRequestBody, n: number) => Reply, over: Partial<LoopInput> = {}, run: () => ChatToolOutcome = () => ok) {
  const up = await startFakeUpstream((b, res, n) => {
    const r = reply(b, n);
    if (r === "silent") return writeSse(res, [], { done: false, keepOpen: true });
    if (typeof r !== "number") return writeSse(res, r);
    res.writeHead(r, { "content-type": "application/json" });
    res.end('{"error":{"message":"unknown field"}}');
  });
  const exec = vi.fn(async () => run());
  const result = await runChatLoop(loopInput({
    upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
    system: "sys", history: [{ role: "user", content: "earlier" }, { role: "assistant", content: "answer" }], user: "question", preloadedToolChars: 0,
    tools: TOOLS, executor: { has: name => TOOLS.some(t => t.name === name), run: exec },
    limits: LIMITS, signal: new AbortController().signal, chargeStep: () => true, emit: () => undefined, ...over,
  }));
  return { result, raw: up.raw, requests: up.requests, exec };
}
const read = (n: number) => callReply("list_notes", {}, `k${n}`);
const last = (b: ChatRequestBody) => b.messages.at(-1)!.content;

type Path = [name: string, over: Partial<LoopInput>, run: () => ChatToolOutcome, message: string];
const PATHS: Path[] = [
  ["the steps", { limits: { ...LIMITS, maxSteps: 3 } }, () => ok, CLOSING_MESSAGE],
  ["the reads", { limits: { ...LIMITS, maxToolCalls: 1 } }, () => ok, closingAfterCut(CLOSING_MESSAGE, "calls")],
  ["the room", {}, () => ({ kind: "budget_exhausted" }), closingAfterCut(CLOSING_MESSAGE, "room")],
  ["the steps, with an unfinished search,", { limits: { ...LIMITS, maxSteps: 3 }, unfinishedSearches: () => ["library"] }, () => ok, closingAfterUnfinished(CLOSING_MESSAGE, ["library"])],
  ["the reads, with an unfinished search,", { limits: { ...LIMITS, maxToolCalls: 1 }, unfinishedSearches: () => ["note"] }, () => ok, closingAfterUnfinished(closingAfterCut(CLOSING_MESSAGE, "calls"), ["note"])],
  ["the time", {}, () => ((skew += 50_000), ok), closingAfterCut(CLOSING_MESSAGE, "time")],
];

describe.each([["in characters", {}], ["in tokens", { budget: TOKENS }]] as const)("the request for the answer, %s", (_unit, unit) => {
  describe.each(PATHS)("after %s ran out", (_name, over, run, message) => {
    it.each([["without", false], ["with", true]] as const)("begins as the one before it, byte for byte, with the same tools: %s a tool that can still be called", async (_with, withEnder) => {
      const r = await ask((b, n) => (last(b) === message ? textReply("Done.") : read(n)), { ...unit, ...over, ...(withEnder ? { endingTools: [noteTool()] } : {}) }, run);
      expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
      const [before, closing] = r.raw.slice(-2) as [string, string];
      const toolsAt = before.indexOf('],"tools":');
      expect(closing.startsWith(before.slice(0, toolsAt))).toBe(true);
      expect(closing.endsWith(`${before.slice(toolsAt, -1)}${withEnder ? "" : ',"tool_choice":"none"'}}`)).toBe(true);
      expect(before).not.toContain("tool_choice");
      expect(last(r.requests.at(-1)!)).toBe(message);
    });

    it("a service that lets the model call a tool all the same: it isn't run, no further request is made, and the text stays", async () => {
      const r = await ask((b, n) => (last(b) === message ? [c({ content: "Half." }), ...read(n)] : read(n)), { ...unit, ...over }, run);
      expect(r.result).toMatchObject({ status: "stopped", code: "step_limit", answer: "Half." });
      expect(r.requests.filter(b => b.tool_choice === "none")).toHaveLength(1);
      expect(r.exec.mock.calls.length).toBeLessThan(r.requests.length);
    });

    it.each([400, 422])("a service that refuses tool_choice with %i is asked once more without tools", async status => {
      const r = await ask((b, n) => (b.tool_choice !== undefined ? status : b.tools ? read(n) : textReply("Done.")), { ...unit, ...over }, run);
      expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
      const [refused, again] = r.requests.slice(-2);
      expect(refused!.tool_choice).toBe("none");
      expect(again).not.toHaveProperty("tools");
      expect(again).not.toHaveProperty("tool_choice");
      expect(again!.messages).toEqual(refused!.messages);
    });
  });

  it("after two empty steps too", async () => {
    const r = await ask((b, n) => (n === 1 ? read(n) : b.tool_choice === undefined ? emptyReply() : textReply("Done.")), unit);
    expect(r.requests.at(-1)).toMatchObject({ tools: r.requests[0]!.tools, tool_choice: "none" });
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
  });

  it("refused without tools as well, or failing in another way: an error, and it isn't asked again", async () => {
    const both = await ask((b, n) => (n === 1 ? read(n) : 400), { ...unit, limits: { ...LIMITS, maxSteps: 2 } });
    expect(both.result).toMatchObject({ status: "error", code: "upstream_error" });
    expect(both.requests.filter(b => b.tool_choice === "none")).toHaveLength(1);
    const broken = await ask((_b, n) => (n === 1 ? read(n) : 500), { ...unit, limits: { ...LIMITS, maxSteps: 2 } });
    expect(broken.result).toMatchObject({ status: "error", code: "upstream_error" });
    expect(broken.requests).toHaveLength(2);
  });
});

it("a service that takes neither stream_options nor tool_choice still answers", async () => {
  const r = await ask((b, n) => (b.stream_options !== undefined || b.tool_choice !== undefined ? 400 : b.tools ? read(n) : textReply("Done.")), { budget: TOKENS, limits: { ...LIMITS, maxSteps: 2 } });
  expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
  expect(r.requests.slice(2).map(b => [b.stream_options !== undefined, b.tool_choice, b.tools !== undefined])).toEqual([[false, "none", true], [false, undefined, false]]);
});

describe("a tool that can still be called, and a model that goes on reading", () => {
  const LAST = { ...LIMITS, maxSteps: 2 };
  it.each([["in the last step", { limits: LAST }, () => ok], ["when the time for reading is up", {}, () => ((skew += 50_000), ok)]] as const)("is asked once more, with the same tools, to only answer: %s", async (_name, over, run) => {
    const note = noteTool();
    const r = await ask(b => (b.tool_choice === "none" ? textReply("Done.") : [c({ content: "Let me read on." }), ...read(b.messages.length)]), { ...over, endingTools: [note], answerOnlyMessage: "Only answer." }, run);
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
    expect(r.requests).toHaveLength(3);
    expect(r.exec).toHaveBeenCalledTimes(1);
    expect(note.prepare).not.toHaveBeenCalled();
    expect(r.requests[2]!.tools).toEqual(r.requests[0]!.tools);
    expect(last(r.requests[2]!)).toContain("Only answer.");
    expect(r.requests[2]!.messages.at(-2)).toMatchObject({ role: "tool", content: expect.stringContaining("budget_exhausted") });
  });

  it("ends when it asks for a read even then", async () => {
    const r = await ask((_b, n) => read(n), { endingTools: [noteTool()], limits: LAST });
    expect(r.result).toMatchObject({ status: "stopped", code: "step_limit" });
    expect(r.requests).toHaveLength(3);
    expect(r.exec).toHaveBeenCalledTimes(1);
  });

  it("the person stops it, or the time runs out, while it is asked once more: it ends there, with what that answer had", async () => {
    const stop = new AbortController();
    const steps = (b: ChatRequestBody) => (b.tool_choice === "none" ? [c({ content: "Half" })] : [c({ content: "Let me read on." }), ...read(b.messages.length)]);
    const stopped = await ask(steps, { endingTools: [noteTool()], limits: LAST, signal: stop.signal, emit: e => void (e.type === "delta" && e.step === 3 && stop.abort()) });
    expect(stopped.result).toMatchObject({ status: "stopped", code: "aborted", answer: "Half" });
    expect(stopped.requests).toHaveLength(3);
    const early = new AbortController();
    const before = await ask(steps, { endingTools: [noteTool()], limits: LAST, signal: early.signal, emit: e => void (e.type === "delta" && e.step === 2 && early.abort()) });
    expect(before.result).toMatchObject({ status: "stopped", code: "aborted" });
    expect(before.requests).toHaveLength(2);
    const late = await ask(b => (b.tool_choice === "none" ? "silent" : steps(b)), { endingTools: [noteTool()], limits: { ...LAST, timeoutMs: 700 } });
    expect(late.result).toMatchObject({ status: "stopped", code: "time_limit", answer: "" });
    expect(late.requests).toHaveLength(3);
  });

  it("asking once more counts against the person's requests", async () => {
    let left = 1;
    const r = await ask((_b, n) => read(n), { endingTools: [noteTool()], limits: LAST, chargeStep: () => left-- > 0 });
    expect(r.result).toMatchObject({ status: "error", code: "too_many_requests" });
    expect(r.requests).toHaveLength(2);
  });
});

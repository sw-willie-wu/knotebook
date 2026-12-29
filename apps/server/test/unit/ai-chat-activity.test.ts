import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runChatLoop, type ChatLoopEvent, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { loopInput, type LoopInput } from "./chat-loop-input.js";
import { c, callReply } from "./chat-upstream-fake.js";

const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

/** A model whose every response is written by the test, on fake timers. */
function start(over: Partial<LoopInput> = {}) {
  const encoder = new TextEncoder();
  const responses: ReadableStreamDefaultController<Uint8Array>[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          responses.push(controller);
          init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    }),
  );
  const events: ChatLoopEvent[] = [];
  const client = new AbortController();
  onTestFinished(() => client.abort());
  const running = runChatLoop(loopInput({
    upstream: { baseUrl: "http://model.test/v1", model: "m", hasStoredKey: false },
    system: "sys",
    history: [],
    user: "question",
    preloadedToolChars: 0,
    tools: [{ name: "list_notes", description: "d", parameters: { type: "object", properties: {} } }],
    executor: { has: n => n === "list_notes", run: async () => ({ kind: "ok", content: "{}", display: { kind: "list", count: 0 } }) },
    limits: { maxSteps: 4, timeoutMs: 240_000, idleMs: 60_000, stepTextChars: 1_000, maxToolCalls: 24, toolResultChars: 10_000, responseBytes: 4_194_304 },
    signal: client.signal,
    chargeStep: () => true,
    emit: e => events.push(e),
    ...over,
  }));
  const write = async (...pieces: unknown[]) => {
    for (const p of pieces) responses.at(-1)!.enqueue(encoder.encode(typeof p === "string" ? p : `data: ${JSON.stringify(p)}\n\n`));
    await flush();
  };
  const pass = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  };
  return { events, running, write, finish: (...pieces: unknown[]) => write(...pieces, "data: [DONE]\n\n"), pass };
}

const waiting = { type: "activity", state: "waiting" };
const thinking = { type: "activity", state: "thinking" };
const reading = { type: "activity", state: "reading" };
const order = (events: ChatLoopEvent[]) => events.map(e => (e.type === "activity" ? e.state : e.type));
const reasoning = (text = "SECRET") => c({ reasoning_content: text });
const callPiece = (args: string, first = false) =>
  c({ tool_calls: [first ? { index: 0, id: "k", type: "function", function: { name: "list_notes", arguments: args } } : { index: 0, function: { arguments: args } }] });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("activity events", () => {
  it("one when the request goes out, one at the first reasoning piece, then at most one every 3 s while pieces keep coming", async () => {
    const s = start();
    await flush();
    expect(s.events).toEqual([waiting]);
    await s.write(reasoning());
    expect(s.events).toEqual([waiting, thinking]);
    for (let t = 0; t < 2_900; t += 100) {
      await s.pass(100);
      await s.write(reasoning());
    }
    expect(s.events).toEqual([waiting, thinking]);
    await s.pass(100);
    await s.write(reasoning());
    expect(s.events).toEqual([waiting, thinking, thinking]);
  });

  it("nothing while the model sends nothing", async () => {
    const s = start();
    await flush();
    await s.write(reasoning());
    await s.pass(59_000);
    expect(s.events).toEqual([waiting, thinking]);
  });

  it("holds the state and nothing else", async () => {
    const s = start();
    await flush();
    await s.write(reasoning(), callPiece('{"query":"SECRET', true));
    await s.pass(3_000);
    await s.write(callPiece('"}'));
    expect(s.events).toHaveLength(3);
    for (const e of s.events) expect(Object.keys(e).sort()).toEqual(["state", "type"]);
  });

  it("tool-call pieces count as the model working", async () => {
    const s = start();
    await flush();
    await s.write(callPiece("{", true));
    expect(s.events).toEqual([waiting, thinking]);
    await s.pass(3_000);
    await s.write(callPiece("}"));
    expect(s.events).toEqual([waiting, thinking, thinking]);
  });

  it("a call of a tool that ends the question is told as drafting, repeated every 3 s while its pieces keep coming", async () => {
    const s = start({ endingTools: [{ def: { name: "create_note", description: "d", parameters: {} }, prepare: async () => ({ kind: "refused", content: "{}" }) }] });
    await flush();
    await s.write(reasoning(), c({ tool_calls: [{ index: 0, id: "k", type: "function", function: { name: "create_note", arguments: "{" } }] }));
    expect(order(s.events)).toEqual(["waiting", "thinking", "drafting"]);
    await s.pass(2_900);
    await s.write(callPiece('"title":'));
    expect(s.events).toHaveLength(3);
    await s.pass(100);
    await s.write(callPiece('"SECRET"'));
    expect(s.events.slice(3)).toEqual([{ type: "activity", state: "drafting" }]);
    await s.finish(callPiece("}"), c({}, "tool_calls"));
    expect(order(s.events).slice(4)).toEqual(["preparing", "waiting"]);
    await s.write(reasoning());
    expect(s.events.at(-1)).toEqual(thinking);
  });

  it("thinking again within 3 s of answer text is told at once", async () => {
    const s = start();
    await flush();
    await s.write(reasoning());
    await s.write(c({ content: "a" }));
    await s.write(reasoning());
    expect(order(s.events)).toEqual(["waiting", "thinking", "delta", "thinking"]);
  });

  it("answer text sends no activity, also with reasoning in the same chunk; reasoning after text is told at once", async () => {
    const s = start();
    await flush();
    await s.write(c({ content: "a" }));
    await s.pass(5_000);
    await s.write(c({ content: "b", reasoning_content: "with text" }));
    expect(order(s.events)).toEqual(["waiting", "delta", "delta"]);
    await s.write(c({}, null), c({}, "stop"));
    expect(order(s.events)).toEqual(["waiting", "delta", "delta"]);
    await s.write(reasoning());
    expect(s.events.at(-1)).toEqual(thinking);
  });

  it.each([
    ["an empty chunk", c({ role: "assistant", content: "" })],
    ["a finish reason", c({}, "stop")],
    ["a chunk without choices", { choices: [] }],
    ["whitespace that isn't streamed yet", c({ content: "\n" })],
    ["an empty data line", "data:\n\n"],
  ])("%s doesn't change the state, but counts as a sign of life after 3 s", async (_name, line) => {
    const s = start();
    await s.pass(2_900);
    await s.write(line);
    expect(s.events).toEqual([waiting]);
    await s.pass(100);
    await s.write(line);
    expect(s.events).toEqual([waiting, thinking]);
  });

  it("a comment line of the model service isn't a sign of life", async () => {
    const s = start();
    await s.pass(10_000);
    await s.write(": ping\n\n");
    expect(s.events).toEqual([waiting]);
  });

  it("says a read has started before it runs, once for several reads, and that the next request went out after them", async () => {
    let release!: () => void;
    const run = vi.fn(
      () => new Promise<ChatToolOutcome>(resolve => (release = () => resolve({ kind: "ok", content: "{}", display: { kind: "list", count: 0 } }))),
    );
    const s = start({ executor: { has: () => true, run } });
    await flush();
    const calls = [0, 1].map(i => ({ index: i, id: `k${i}`, type: "function", function: { name: "list_notes", arguments: "{}" } }));
    await s.finish(c({ tool_calls: calls }), c({}, "tool_calls"));
    expect(run).toHaveBeenCalledTimes(1);
    expect(s.events).toEqual([waiting, thinking, reading]);
    await s.pass(20_000);
    expect(s.events).toHaveLength(3);
    release();
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
    release();
    await flush();
    expect(order(s.events)).toEqual(["waiting", "thinking", "reading", "tool", "tool", "waiting"]);
  });

  it("a call that is refused without a read never says reading", async () => {
    const s = start();
    await flush();
    await s.finish(...callReply("no_such_tool", {}));
    expect(order(s.events)).toEqual(["waiting", "thinking", "tool", "waiting"]);
  });

  it("nothing after the question has stopped", async () => {
    const s = start();
    await flush();
    await s.write(`data: ${JSON.stringify(c({ content: "x".repeat(1_001) }))}\n\ndata: ${JSON.stringify(reasoning())}\n\n`);
    expect(await s.running).toMatchObject({ code: "answer_limit" });
    expect(s.events).toEqual([waiting]);
  });

  it("leaves the idle and total limits as they were", async () => {
    const quiet = start();
    await flush();
    await quiet.write(reasoning());
    let ended = false;
    void quiet.running.then(() => (ended = true));
    await quiet.pass(59_999);
    expect(ended).toBe(false);
    await quiet.pass(1);
    expect(await quiet.running).toMatchObject({ code: "idle_timeout" });

    const busy = start();
    await flush();
    for (let t = 0; t < 230_000; t += 10_000) {
      await busy.write(reasoning());
      await busy.pass(10_000);
    }
    await busy.pass(10_000);
    expect(await busy.running).toMatchObject({ code: "time_limit" });
  });
});

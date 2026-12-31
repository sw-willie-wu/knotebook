import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatBudget, type ChatBudget } from "../../src/ai/chat/budget.js";
import { runChatLoop, SOURCES_MAX, STEP_READ_CHARS, type ChatEndingTool, type ChatLoopInput, type ChatToolBudget, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import { runReadFileParts } from "../../src/ai/chat/read-sections.js";
import { BUDGET_EXHAUSTED_MESSAGE, closingAfterCut, CLOSING_MESSAGE, HELD_BACK_MESSAGE, READ_CUT_REASON, refusalContent } from "../../src/ai/chat/strings.js";
import { NOT_SENT_BUDGET, NOT_SENT_FILE_PARTS, TRUNCATED_BUDGET } from "../../src/ai/chat/tools.js";
import { toolResult } from "../../src/mcp/tool-result.js";
import { loopInput, type LoopInput, type LoopLimits } from "./chat-loop-input.js";
import { c, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./chat-upstream-fake.js";

const LIMITS: LoopLimits = { maxSteps: 16, timeoutMs: 90_000, idleMs: 60_000, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 400_000, responseBytes: 16_777_216 };
const NAMES = ["search_notes", "read_note_section", "read_note_attachment"];
const TOOLS = NAMES.map(name => ({ name, description: "d", parameters: { type: "object", properties: {} } }));
const tokens = (contextTokens: number) => chatBudget({ contextTokens, fixedChars: 0, limits: { questionChars: 0, historyChars: 0, toolResultChars: 0 } });
const BIG = tokens(262_144);
const FILE = "f1";

// Added to the clock instead of waiting; the loop's own timers keep to real time.
let skew = 0;
beforeEach(() => {
  skew = 0;
  const now = performance.now.bind(performance);
  vi.spyOn(performance, "now").mockImplementation(() => now() + skew);
});
afterEach(() => vi.restoreAllMocks());

const page = (n: number, parts: number, o: { chars?: number; cut?: boolean } = {}) =>
  toolResult({
    attachment: { name: "report.pdf", status: "done", parts },
    part: { id: `p${n}`, kind: "page", number: n, text: `[page ${n}]`.padEnd(o.chars ?? 0, "x") },
    truncated: o.cut === true,
    nextOffset: o.cut === true ? 4_000 : null,
    nextSectionId: n < parts ? `p${n + 1}` : null,
  });
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `p${from + i}`);

/** Reads parts of one file the way the executor does; every other call is a search. */
async function readFile(parts: number, args: { section_ids: string[]; offset?: number }, budget: ChatToolBudget, o: { chars?: number; cut?: string; each?: () => void } = {}): Promise<ChatToolOutcome> {
  const out = await runReadFileParts(args.section_ids, async id => {
    o.each?.();
    return page(Number(id.slice(1)), parts, { chars: o.chars, cut: o.cut === id && args.offset === undefined });
  }, budget, [], new AbortController().signal);
  if (out.kind === "budget_exhausted") return out;
  if (out.kind === "held_back") return { ...out, asked: { of: FILE, read: [], notSent: args.section_ids } };
  if (out.kind === "refused") return { kind: "refused", content: out.content, display: { kind: "failed", reason: out.reason }, calls: out.calls };
  return {
    kind: "ok", content: out.content, display: { kind: "list", count: 0 }, calls: out.calls, ...(out.cut === undefined ? {} : { cut: out.cut }),
    asked: { of: FILE, parts, read: out.read.map(r => ({ id: r.part.id, from: args.offset ?? 0, end: !r.truncated })), notSent: out.notSent },
  };
}

type Run = (name: string, args: { section_ids: string[]; offset?: number }, budget: ChatToolBudget, n: number) => ChatToolOutcome | Promise<ChatToolOutcome>;
/** `budget` null: a model without a context size. */
async function ask(reply: (b: ChatRequestBody, n: number) => unknown[], run: Run, { budget = BIG, ...over }: Omit<Partial<LoopInput>, "budget"> & { budget?: ChatBudget | null } = {}) {
  const up = await startFakeUpstream((b, res, n) => writeSse(res, reply(b, n)));
  const exec = vi.fn(run);
  let n = 0;
  const result = await runChatLoop(
    loopInput({
      upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
      system: "sys", history: [], user: "question", preloadedToolChars: 0, tools: TOOLS,
      executor: { has: name => NAMES.includes(name), run: (name, args, budget) => exec(name, args as never, budget, ++n) as Promise<ChatToolOutcome> },
      limits: LIMITS, ...(budget === null ? {} : { budget }), signal: new AbortController().signal, chargeStep: () => true, emit: () => undefined,
      ...over,
    }),
  );
  return { result, cut: result.usage?.readCut, requests: up.requests, exec };
}
const several = (...calls: Array<[string, unknown]>) => [
  c({ tool_calls: calls.map(([name, args], index) => ({ index, id: `k${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }),
  c({}, "tool_calls"),
];
const parts = (from: number, to: number): [string, unknown] => ["read_note_attachment", { section_ids: ids(from, to) }];
const search: [string, unknown] = ["search_notes", { query: "a" }];
const ok = (content = "{}", extra: object = {}): ChatToolOutcome => ({ kind: "ok", content, display: { kind: "list", count: 0 }, ...extra });
const results = (b: ChatRequestBody) => b.messages.filter(m => m.role === "tool").map(m => m.content as string);
const last = (b: ChatRequestBody) => b.messages.at(-1)!.content as string;
const pagesIn = (b: ChatRequestBody) => results(b).flatMap(t => t.match(/\[page \d+\]/g) ?? []).length;
const inTurn = (steps: unknown[][]) => (b: ChatRequestBody, n: number) => (b.tool_choice === undefined ? steps[n - 1] : undefined) ?? textReply("Done.");
/** Ten pages a step, from the first to the last. */
const wholeFile = (total: number) => Array.from({ length: Math.ceil(total / 10) }, (_, i) => several(parts(i * 10 + 1, Math.min(total, i * 10 + 10))));

describe("reads of text with a model whose context size is given", () => {
  it("60 pages aren't stopped at 24 reads", async () => {
    const r = await ask(inTurn(wholeFile(60)), (_n, a, b) => readFile(60, a, b, { chars: 4_000 }));
    expect(pagesIn(r.requests.at(-1)!)).toBe(60);
    expect(r.requests.at(-1)!.tool_choice).toBeUndefined();
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
    expect(r.cut).toBeUndefined();
  });

  it("50 pages in one call; calls of the same step share the room, and together stay within it", async () => {
    const fits = await ask(inTurn([several(parts(1, 60))]), (_n, a, b) => readFile(352, a, b, { chars: 700 }));
    expect(pagesIn(fits.requests[1]!)).toBe(50);
    const small = tokens(65_536);
    const shared = await ask(inTurn([several(parts(1, 50), parts(51, 100), parts(101, 150))]), (_n, a, b) => readFile(352, a, b, { chars: 2_000 }), { budget: small });
    const [first, second, third] = results(shared.requests[1]!).map(t => (t.match(/\[page \d+\]/g) ?? []).length);
    expect(first).toBeGreaterThan(10);
    expect(second).toBeLessThan(first!);
    expect(third).toBeLessThanOrEqual(second!);
    const offered = shared.exec.mock.calls.map(call => call[2].chars);
    expect(results(shared.requests[1]!).map((t, i) => t.length <= offered[i]!)).toEqual([true, true, true]);
    expect(shared.result.usage!.total).toBeLessThanOrEqual(small.sendMax);
  });

  it("without a context size they still are, and the reason is the reads", async () => {
    const r = await ask(inTurn(wholeFile(60)), (_n, a, b) => readFile(60, a, b), { budget: null });
    expect(r.requests).toHaveLength(5);
    expect(pagesIn(r.requests[4]!)).toBe(24);
    expect(JSON.parse(results(r.requests[3]!)[2]!)).toMatchObject({ notSent: ids(25, 30), more: NOT_SENT_BUDGET.calls });
    expect(results(r.requests[4]!)[3]).toBe(refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE.calls));
    expect(last(r.requests[4]!)).toBe(closingAfterCut(CLOSING_MESSAGE, "calls"));
    expect(r).toMatchObject({ cut: "calls", result: { status: "complete" } });
  });

  it("searches are counted as before, and reads of text take none of their number", async () => {
    const steps = [several(parts(1, 10), ["read_note_section", { section_ids: ["a"] }], search), several(search, search)];
    const r = await ask(inTurn(steps), (name, a, b) => (name === "read_note_attachment" ? readFile(10, a, b) : ok()), { limits: { ...LIMITS, maxToolCalls: 2 } });
    expect(r.exec.mock.calls.map(call => [call[0], call[2].calls])).toEqual([["read_note_attachment", Infinity], ["read_note_section", Infinity], ["search_notes", 2], ["search_notes", 1]]);
    expect(r.cut).toBe("calls");
  });

  it("a page read over and over ends for lack of room, within one step and over many", async () => {
    const again = (_n: string, a: { section_ids: string[] }, b: ChatToolBudget) => readFile(352, a, b, { chars: 4_000 });
    const oneStep = await ask(inTurn([several(...Array.from({ length: 200 }, () => parts(7, 7)))]), again, { budget: tokens(32_768) });
    expect(oneStep.exec.mock.calls.length).toBeLessThan(20);
    expect(oneStep).toMatchObject({ cut: "room", result: { status: "complete", answer: "Done." } });
    expect(results(oneStep.requests[1]!).at(-1)).toBe(refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE.room));
    expect(last(oneStep.requests[1]!)).toBe(closingAfterCut(CLOSING_MESSAGE, "room"));
    const manySteps = await ask(b => (b.tool_choice === undefined ? several(parts(7, 7)) : textReply("Done.")), again, { budget: tokens(32_768), limits: { ...LIMITS, maxSteps: 100 } });
    expect(manySteps.requests.length).toBeLessThan(20);
    expect(manySteps.cut).toBe("room");
  });

  it("reads that only fail end too, once the calls and refusals of the step have filled the room", async () => {
    const r = await ask(inTurn([several(...Array.from({ length: 700 }, () => parts(7, 7)))]), () => ({ kind: "refused", content: refusalContent("not_found", "n".repeat(100)), display: { kind: "failed", reason: "not_found" } }), { budget: tokens(32_768) });
    expect(r.exec.mock.calls.length).toBeLessThan(500);
    expect(r).toMatchObject({ cut: "room", result: { status: "complete" } });
  });

  it("more notes than an answer can store as its sources: the first ones are kept", async () => {
    const r = await ask(inTurn([several(...Array.from({ length: SOURCES_MAX + 5 }, (): [string, unknown] => ["read_note_section", {}]))]), (_n, _a, _b, n) => ok("{}", { sourceNoteId: `n${n}` }));
    expect(r.exec).toHaveBeenCalledTimes(SOURCES_MAX + 5);
    expect(r.result.sourceNoteIds).toEqual(Array.from({ length: SOURCES_MAX }, (_, i) => `n${i + 1}`));
  });
});

describe("what one step brings back with a model whose context size is given", () => {
  const dense = (_n: string, a: { section_ids: string[]; offset?: number }, b: ChatToolBudget) => readFile(352, a, b, { chars: 3_340 });
  const sizeOf = (b: ChatRequestBody, from = 0) => results(b).slice(from).reduce((n, t) => n + t.length, 0);

  it("one call stays within 50,000 characters and lists the rest, which the next step reads", async () => {
    const r = await ask(inTurn([several(parts(1, 50)), several(parts(15, 64))]), dense);
    const [first, second] = results(r.requests[2]!).map(t => JSON.parse(t) as { parts: Array<{ id: string }>; notSent: string[]; more: string });
    expect(first!.parts.map(p => p.id)).toEqual(ids(1, 14));
    expect(first).toMatchObject({ notSent: ids(15, 50), more: NOT_SENT_FILE_PARTS });
    expect(second!.parts.map(p => p.id)).toEqual(ids(15, 28));
    expect(sizeOf(r.requests[1]!)).toBeLessThanOrEqual(STEP_READ_CHARS);
    expect(sizeOf(r.requests[2]!, 1)).toBeLessThanOrEqual(STEP_READ_CHARS);
    expect(r.result).toMatchObject({ status: "complete", answer: "Done." });
    expect(r.cut).toBeUndefined();
  });

  it("the calls of a step share them; one that gets nothing can be made again, and nothing is marked or shown as failed", async () => {
    const events: unknown[] = [];
    const r = await ask(inTurn([several(parts(1, 10), parts(11, 20), parts(21, 30)), several(parts(21, 30))]), dense, { emit: e => events.push(e) });
    const [first, second, third] = results(r.requests[1]!);
    expect(first!.length + second!.length).toBeLessThanOrEqual(STEP_READ_CHARS);
    expect(JSON.parse(second!)).toMatchObject({ notSent: ids(15, 20), more: NOT_SENT_FILE_PARTS });
    expect(third).toBe(refusalContent("held_back", HELD_BACK_MESSAGE));
    expect(r.requests[1]!).not.toHaveProperty("tool_choice");
    expect(pagesIn(r.requests[2]!)).toBe(14 + 10);
    expect(r.cut).toBeUndefined();
    expect(events.filter(e => (e as { type: string }).type === "tool")).toHaveLength(3);
  });

  it("the first call of a step always has all of them", async () => {
    const r = await ask(inTurn([several(parts(1, 50)), several(parts(20, 20))]), dense);
    expect(r.exec.mock.calls.map(call => call[2].stepChars)).toEqual([STEP_READ_CHARS, STEP_READ_CHARS]);
  });

  it("a search that is held back takes none of the reads that are counted", async () => {
    const r = await ask(inTurn([several(parts(1, 50), search), several(search)]), (name, a, b, n) => (name === "read_note_attachment" ? dense(name, a, b) : n === 2 ? { kind: "held_back" } : ok()), { limits: { ...LIMITS, maxToolCalls: 1 } });
    expect(r.exec).toHaveBeenCalledTimes(3);
    expect(r.cut).toBeUndefined();
  });

  it("without a context size there is no such limit", async () => {
    const r = await ask(inTurn([several(parts(1, 10), parts(11, 20))]), (_n, a, b) => readFile(352, a, b, { chars: 4_000 }), { budget: null });
    expect(r.exec.mock.calls.every(call => !("stepChars" in call[2]))).toBe(true);
    expect(pagesIn(r.requests[1]!)).toBe(20);
  });

  it("at the last of the steps, a whole call that was held back is marked too", async () => {
    const r = await ask(inTurn([several(parts(100, 113), parts(200, 210))]), dense, { limits: { ...LIMITS, maxSteps: 2 } });
    expect(results(r.requests[1]!)[1]).toBe(refusalContent("held_back", HELD_BACK_MESSAGE));
    expect(r.cut).toBe("calls");
  });

  it("at the last of the steps, what was held back is known to be unread: marked for the steps", async () => {
    const r = await ask(inTurn([several(parts(100, 150))]), dense, { limits: { ...LIMITS, maxSteps: 2 } });
    expect(r.cut).toBe("calls");
  });
});

describe("half of the time is for reading", () => {
  it.each([["with a context size", BIG], ["without one", null]] as const)("%s: the next request asks for the answer, which is given and marked", async (_name, budget) => {
    const ender: ChatEndingTool = { def: { name: "create_note", description: "d", parameters: {} }, prepare: async () => ({ kind: "refused", content: "no" }) };
    const r = await ask(inTurn([several(parts(1, 5)), several(parts(6, 10))]), async (_n, a, b, n) => {
      const out = await readFile(352, a, b);
      skew += n === 1 ? 40_000 : 6_000;
      return out;
    }, { budget, endingTools: [ender] });
    expect(r.requests).toHaveLength(3);
    expect((r.requests[1]!.tools as unknown[]).length).toBe(NAMES.length + 1);
    expect(r.requests[2]!.tools).toEqual(r.requests[1]!.tools);
    expect(last(r.requests[2]!)).toBe(closingAfterCut(CLOSING_MESSAGE, "time"));
    expect(r).toMatchObject({ cut: "time", result: { status: "complete", answer: "Done." } });
    expect(r.result.code).toBeUndefined();
  });

  describe("a step that would end past it isn't begun", () => {
    /** Each step takes this much of the time, `waits` of it for the person's next window of reads; how many steps read, and when the answer was asked for. */
    const paced = async (timeoutMs: number, stepMs: number, o: { waits?: number; tool?: [string, unknown]; makeRoom?: ChatLoopInput["makeRoom"]; budget?: ChatBudget | null } = {}) => {
      const from = performance.now();
      const ends: number[] = [];
      const r = await ask((b, n) => {
        if (last(b).includes(CLOSING_MESSAGE)) return textReply("Done.");
        return several(o.tool ?? parts(n * 10 - 9, n * 10));
      }, (name, a, b) => {
        skew += stepMs;
        b.waited!(o.waits ?? 0);
        ends.push(performance.now() - from);
        return name === "search_notes" ? ok() : readFile(5_000, a, b);
      }, { limits: { ...LIMITS, timeoutMs, maxSteps: 100 }, ...(o.makeRoom ? { makeRoom: o.makeRoom } : {}), ...(o.budget === undefined ? {} : { budget: o.budget }) });
      expect(r).toMatchObject({ cut: "time", result: { status: "complete", answer: "Done." } });
      return { steps: ends.length, at: ends.at(-1)! };
    };

    it.each([["with a context size", BIG], ["without one", null]] as const)("%s: one more step of 25 s would end past 45 s of 90 s", async (_name, budget) => {
      expect((await paced(90_000, 25_000, { budget })).steps).toBe(1);
    });

    it("one that would end before it is", async () => {
      expect((await paced(90_000, 14_000)).steps).toBe(3);
    });

    it.each([
      ["the shortest time, a slow model: what the first step asked for is read, then the answer", 30_000, 8_000, 1],
      ["a short time", 60_000, 8_000, 3],
      ["the longest time: a step more or less hardly matters", 3_600_000, 28_000, 64],
    ])("%s", async (_name, timeoutMs, stepMs, steps) => {
      const r = await paced(timeoutMs, stepMs);
      expect(r.steps).toBe(steps);
      expect(timeoutMs - r.at).toBeGreaterThan(timeoutMs / 2);
    });

    it("the wait for the next window of reads doesn't make the next step longer", async () => {
      expect((await paced(90_000, 25_000, { waits: 20_000 })).steps).toBe(2);
    });

    it("nor does making room for the conversation", async () => {
      const makeRoom: ChatLoopInput["makeRoom"] = async m => {
        skew += 30_000;
        return m;
      };
      expect((await paced(90_000, 14_000, { makeRoom })).steps).toBe(3);
    });

    it("not before any text was read: a search alone leaves the next step to read", async () => {
      expect((await paced(90_000, 25_000, { tool: search })).steps).toBe(2);
      const r = await ask(inTurn([several(search), several(parts(1, 10))]), async (name, a, b) => {
        const out = name === "search_notes" ? ok() : await readFile(352, a, b);
        skew += 25_000;
        return out;
      });
      expect(pagesIn(r.requests.at(-1)!)).toBe(10);
    });
  });

  it("making room for the conversation isn't counted", async () => {
    const makeRoom: ChatLoopInput["makeRoom"] = async m => {
      skew += 80_000;
      return m;
    };
    const r = await ask(inTurn([several(parts(1, 5)), several(parts(6, 10))]), (_n, a, b) => readFile(10, a, b), { makeRoom });
    expect(r.requests[2]!.tool_choice).toBeUndefined();
    expect(r.cut).toBeUndefined();
  });

  it("a call for several parts stops where the time ran out and lists the rest", async () => {
    let read = 0;
    const each = () => {
      if (++read === 3) skew += 46_000;
    };
    const r = await ask(inTurn([several(parts(1, 10), parts(11, 20))]), (_n, a, b) => readFile(352, a, b, { each }));
    const [first, second] = results(r.requests[1]!);
    expect(JSON.parse(first!)).toMatchObject({ parts: [{ id: "p1" }, { id: "p2" }, { id: "p3" }], notSent: ids(4, 10), more: NOT_SENT_BUDGET.time });
    expect(second).toBe(refusalContent("budget_exhausted", BUDGET_EXHAUSTED_MESSAGE.time));
    expect(r.exec).toHaveBeenCalledTimes(1);
    expect(r.cut).toBe("time");
  });

  it("the rest of a part that was cut can't be read either then", async () => {
    const r = await ask(inTurn([several(parts(1, 3))]), (_n, a, b) => readFile(352, a, b, { cut: "p1", each: () => (skew = 46_000) }));
    expect(JSON.parse(results(r.requests[1]!)[0]!)).toMatchObject({ notSent: ["p2", "p3"], more: `${NOT_SENT_BUDGET.time} ${TRUNCATED_BUDGET.time}` });
  });

  it.each([["all that a slow model's step asked for is still read", 0, 20], ["unless the reads themselves take long", 1_000, 5]])("%s", async (_name, perPage, pages) => {
    const r = await ask((_b, n) => {
      if (n > 1) return textReply("Done.");
      skew = 50_000;
      return several(parts(1, 10), parts(11, 20));
    }, (_n, a, b) => readFile(352, a, b, { each: () => (skew += perPage) }));
    expect(pagesIn(r.requests[1]!)).toBe(pages);
    expect(r.requests[1]!.tool_choice).toBe("none");
    expect(r.cut).toBe("time");
  });

  it("not marked when nothing was read: the first step was empty", async () => {
    const r = await ask((_b, n) => {
      skew = 50_000;
      return n === 1 ? [c({ content: "" }), c({}, "stop")] : textReply("Done.");
    }, () => ok());
    expect(r.requests).toHaveLength(2);
    expect(last(r.requests[1]!)).toBe(CLOSING_MESSAGE);
    expect(r.cut).toBeUndefined();
  });
});

describe("the last of the steps", () => {
  const lastOf = (steps: unknown[][], o: { parts?: number; cut?: string } = {}) =>
    ask(inTurn(steps), (name, a, b) => (name === "search_notes" ? ok() : readFile(o.parts ?? 352, a, b, { cut: o.cut })), { limits: { ...LIMITS, maxSteps: steps.length + 1 } });

  it.each<[string, unknown[][], { parts?: number; cut?: string }]>([
    ["a file is being read in order from its start", [several(parts(1, 10)), several(parts(11, 20))], {}],
    ["a file is being read on from where an earlier step began", [several(parts(40, 45)), several(parts(46, 50))], {}],
    ["parts asked for were held back", [several(parts(100, 155))], {}],
    ["a part was cut and not read on", [several(parts(30, 30))], { cut: "p30" }],
  ])("marked, with the reason told: %s", async (_name, steps, o) => {
    const r = await lastOf(steps, o);
    expect(r).toMatchObject({ cut: "calls", result: { status: "complete", answer: "Done." } });
    expect(last(r.requests.at(-1)!)).toBe(closingAfterCut(CLOSING_MESSAGE, "calls"));
  });

  it.each<[string, unknown[][], { parts?: number; cut?: string }]>([
    ["the file was read to its end", [several(parts(1, 10)), several(parts(11, 20))], { parts: 20 }],
    ["also by several calls of one step", [several(parts(11, 20), parts(1, 10))], { parts: 20 }],
    ["the parts held back were read by another call", [several(parts(1, 12), parts(11, 12))], { parts: 12 }],
    ["only a page from the middle was wanted", [several(parts(50, 50))], {}],
    ["the cut part was read on", [several(parts(30, 30)), several(["read_note_attachment", { section_ids: ["p30"], offset: 4_000 }])], { cut: "p30" }],
    ["also in the same step", [several(parts(30, 30), ["read_note_attachment", { section_ids: ["p30"], offset: 4_000 }])], { cut: "p30" }],
    ["the model had gone on to something else", [several(parts(1, 10)), several(search)], {}],
  ])("not marked: %s", async (_name, steps, o) => {
    const r = await lastOf(steps, o);
    expect(r.requests.at(-1)!.tool_choice).toBe("none");
    expect(last(r.requests.at(-1)!)).toBe(CLOSING_MESSAGE);
    expect(r.result.status).toBe("complete");
    expect(r.cut).toBeUndefined();
  });

  it("marked when the model asks for another read", async () => {
    const r = await ask(() => several(search), () => ok(), { limits: { ...LIMITS, maxSteps: 3 } });
    expect(r).toMatchObject({ cut: "calls", result: { status: "stopped", code: "step_limit" } });
  });
});

it("the three reasons are told apart in everything the model is told", () => {
  for (const texts of [READ_CUT_REASON, BUDGET_EXHAUSTED_MESSAGE, NOT_SENT_BUDGET, TRUNCATED_BUDGET]) {
    expect(Object.keys(texts).sort()).toEqual(["calls", "room", "time"]);
    for (const cut of ["room", "calls", "time"] as const) expect(texts[cut].startsWith(READ_CUT_REASON[cut])).toBe(true);
  }
  expect(new Set(Object.values(READ_CUT_REASON)).size).toBe(3);
  expect(closingAfterCut("x", "time")).toMatch(/^The time for reading in this question is used up\..*suggest that the user ask another question about the pages.* x$/);
});

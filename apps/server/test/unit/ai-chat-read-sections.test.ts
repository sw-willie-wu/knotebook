import { describe, expect, it, vi } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { runChatLoop, type ChatToolBudget, type ChatToolExecutor, type ChatToolOutcome } from "../../src/ai/chat/loop.js";
import {
  BOTH_SECTION_FORMS_MESSAGE,
  BOTH_PART_FORMS_MESSAGE,
  normalizePartArgs,
  normalizeSectionArgs,
  OFFSET_NEEDS_ONE_ID_MESSAGE,
  RANGE_INVALID_MESSAGE,
  TOO_MANY_PARTS_MESSAGE,
  runReadFileParts,
  runReadSections,
  type ReadSectionsArgs,
  type SectionReader,
} from "../../src/ai/chat/read-sections.js";
import { READ_CUT_REASON, refusalContent } from "../../src/ai/chat/strings.js";
import { chatToolSchemas, ignoredArguments, NOT_SENT_BUDGET, NOT_SENT_FILE_PARTS, NOT_SENT_SPLIT, sectionsResult, TRUNCATED_BUDGET, type SectionEntry, type SectionsResultPart } from "../../src/ai/chat/tools.js";
import { toolError, toolResult } from "../../src/mcp/tool-result.js";
import { loopInput, type LoopLimits } from "./chat-loop-input.js";
import { callReply, recordedStrings, startFakeUpstream, textReply, writeSse } from "./chat-upstream-fake.js";

const rec = recordedStrings();
// Changed after the recording: the address of a `_top` section has link text too.
// So has the reason a reading ended early.
const withReason = (recorded: string) => recorded.replaceAll("The reading budget for this question is used up", READ_CUT_REASON.calls);
const withLinkText = (recorded: string) => withReason(recorded).replace(/or (\/notes\/[0-9a-f-]{36}) for _top\./, "or [<note title>]($1) for _top.");
type Recorded = { sections: SectionsResultPart[]; notSent?: string[]; more?: string; lastEdited?: unknown; note: string };
const parsed = (k: keyof typeof rec.toolResults) => JSON.parse(rec.toolResults[k]) as Recorded;
const noteIdOf = (r: Recorded) => /\/notes\/([0-9a-f-]{36})#/.exec(r.note)![1]!;

const LAST_EDITED = { at: "2026-12-01T00:00:00.000Z", byHandle: "alice", agentLabel: null };
const NOT_FOUND_MESSAGE = "No note with that id. It may not exist, it may not be shared with you, or it may belong to a group you aren't in.";

/** What MCP `read_note_section` gives for one page, with the two fields a chat result must not carry. */
function mcpSection(e: SectionEntry, lastEdited: unknown = LAST_EDITED): CallToolResult {
  return toolResult({
    section: { id: e.id, level: e.level, chars: e.chars, markdown: e.markdown, ...(e.truncated ? {} : { fingerprint: "fp-" + e.id }) },
    truncated: e.truncated,
    nextOffset: e.nextOffset,
    lastEdited,
    ...(e.truncated ? { note: "mcp note about finishing the section" } : {}),
  });
}
const entry = (id: string, markdown: string): SectionEntry => ({ id, level: 2, chars: markdown.length, markdown, truncated: false, nextOffset: null });

type Reply = SectionEntry | CallToolResult;
function fakeReader(replies: Record<string, Reply>, lastEdited: unknown = LAST_EDITED) {
  const read = vi.fn<SectionReader>(async a => {
    const r = replies[a.section_id];
    if (r === undefined) throw new Error(`no reply for ${a.section_id}`);
    return "content" in r ? r : mcpSection(r, lastEdited);
  });
  return read;
}

/** The recorded result's sections as replies, plus a short one for every id it held back. */
function recordedReader(r: Recorded) {
  const replies: Record<string, Reply> = {};
  for (const s of r.sections) if ("markdown" in s) replies[s.id] = s;
  for (const id of r.notSent ?? []) replies[id] = entry(id, `## Held back ${id}\n\nShort.`);
  return fakeReader(replies, r.lastEdited);
}
const idsOf = (r: Recorded) => [...r.sections.map(s => s.id), ...(r.notSent ?? [])];

const signal = () => new AbortController().signal;
const budget = (chars: number, calls: number): ChatToolBudget => ({ chars, calls });
const run = (args: ReadSectionsArgs, read: SectionReader, b: ChatToolBudget, listChars = 8_000, ignored: readonly string[] = [], s = signal()) =>
  runReadSections(args, read, b, listChars, ignored, s);
const contentOf = (o: Awaited<ReturnType<typeof runReadSections>>) => {
  if (o.kind === "budget_exhausted" || o.kind === "held_back") throw new Error(o.kind);
  return o.content;
};

describe("the recorded multi-section results, rebuilt", () => {
  it("five sections in one call: the recorded result, with or without reads left, and no `more` when the last read cut nothing", async () => {
    const r = parsed("sections");
    for (const calls of [24, 5]) {
      const read = recordedReader(r);
      const out = await run({ note_id: noteIdOf(r), section_ids: idsOf(r) }, read, budget(40_000, calls));
      expect(out).toMatchObject({ kind: "ok", count: 5, calls: 5 });
      expect(contentOf(out)).toBe(withLinkText(rec.toolResults.sections));
      expect(JSON.parse(contentOf(out))).not.toHaveProperty("more");
    }
  });

  it("one read left for three ids: reads one, holds back two, and says the budget is used up", async () => {
    const r = parsed("sections_not_sent_budget");
    const read = recordedReader(r);
    const out = await run({ note_id: noteIdOf(r), section_ids: idsOf(r) }, read, budget(40_000, 1));
    expect(read).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ kind: "ok", count: 1, calls: 1 });
    expect(contentOf(out)).toBe(withLinkText(rec.toolResults.sections_not_sent_budget));
  });

  it("the last read stops inside a long section: TRUNCATED_BUDGET right after `sections`", async () => {
    const r = parsed("sections_truncated_budget");
    const out = await run({ note_id: noteIdOf(r), section_ids: idsOf(r) }, recordedReader(r), budget(40_000, 4));
    expect(contentOf(out)).toBe(withLinkText(rec.toolResults.sections_truncated_budget));
    expect(Object.keys(JSON.parse(contentOf(out)))).toEqual(["sections", "more", "lastEdited", "note"]);
  });

  it("the same long section with reads left: no `more`", async () => {
    const r = parsed("sections_truncated_budget");
    const out = await run({ note_id: noteIdOf(r), section_ids: idsOf(r) }, recordedReader(r), budget(40_000, 5));
    expect(contentOf(out)).toBe(sectionsResult({ noteId: noteIdOf(r), sections: r.sections, lastEdited: r.lastEdited }));
  });

  it("reads used up with a held-back id and a cut section: the two sentences joined in one `more`", async () => {
    const r = parsed("sections_not_sent_truncated_budget");
    const read = recordedReader(r);
    const out = await run({ note_id: noteIdOf(r), section_ids: idsOf(r) }, read, budget(40_000, 3));
    expect(read).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ kind: "ok", count: 3, calls: 3 });
    expect(contentOf(out)).toBe(withLinkText(rec.toolResults.sections_not_sent_truncated_budget));
    expect(JSON.parse(contentOf(out)).more).toBe(`${NOT_SENT_BUDGET.calls} ${TRUNCATED_BUDGET.calls}`);
  });

  it("the one-section form on the long section with its last read: TRUNCATED_BUDGET right after `sections`", async () => {
    const r = parsed("sections_truncated_budget");
    const normalized = normalizeSectionArgs({ note_id: noteIdOf(r), section_id: "5bd8ae6054" });
    if ("message" in normalized) throw new Error(normalized.message);
    const out = await run(chatToolSchemas({ searchLimit: 10, listNotesLimit: 5, listChars: 8_000 }, { hasExtractor: true }).read_note_section.parse(normalized.args), recordedReader(r), budget(40_000, 1));
    const body = JSON.parse(contentOf(out));
    expect(body.more).toBe(TRUNCATED_BUDGET.calls);
    expect(Object.keys(body)).toEqual(["sections", "more", "lastEdited", "note"]);
  });
});

describe("reads are counted by section", () => {
  const five = ["s1", "s2", "s3", "s4", "s5"];
  const shortReplies = Object.fromEntries(five.map(id => [id, entry(id, `## ${id}\n\nText of ${id}.`)]));

  it("two reads left for five ids: reads two, holds back three, `calls` is 2", async () => {
    const read = fakeReader(shortReplies);
    const out = await run({ note_id: "n1", section_ids: five }, read, budget(40_000, 2));
    expect(read).toHaveBeenCalledTimes(2);
    expect(out).toMatchObject({ kind: "ok", count: 2, calls: 2 });
    const body = JSON.parse(contentOf(out));
    expect(body.notSent).toEqual(["s3", "s4", "s5"]);
    expect(body.more).toBe(NOT_SENT_BUDGET.calls);
  });
});

describe("why a section was held back", () => {
  const big = entry("a", "x".repeat(7_000));
  const second = entry("b", "y".repeat(2_000));

  it("the per-call size cut it with reads left: NOT_SENT_SPLIT", async () => {
    const out = await run({ note_id: "n1", section_ids: ["a", "b"] }, fakeReader({ a: big, b: second }), budget(40_000, 24), 8_000);
    expect(out).toMatchObject({ kind: "ok", count: 1, calls: 2 });
    const body = JSON.parse(contentOf(out));
    expect(body.notSent).toEqual(["b"]);
    expect(body.more).toBe(NOT_SENT_SPLIT);
  });

  it("the per-call size cut it on the last read: NOT_SENT_BUDGET, not SPLIT", async () => {
    const out = await run({ note_id: "n1", section_ids: ["a", "b"] }, fakeReader({ a: big, b: second }), budget(40_000, 2), 8_000);
    expect(out).toMatchObject({ kind: "ok", count: 1, calls: 2 });
    const body = JSON.parse(contentOf(out));
    expect(body.notSent).toEqual(["b"]);
    expect(body.more).toBe(NOT_SENT_BUDGET.calls);
  });

  it("what is left of the question's budget cut it: NOT_SENT_BUDGET", async () => {
    const out = await run(
      { note_id: "n1", section_ids: ["a", "b"] },
      fakeReader({ a: entry("a", "x".repeat(5_000)), b: second }),
      budget(7_500, 24),
      8_000,
    );
    expect(out).toMatchObject({ kind: "ok", count: 1, calls: 2 });
    const body = JSON.parse(contentOf(out));
    expect(body.notSent).toEqual(["b"]);
    expect(body.more).toBe(NOT_SENT_BUDGET.room);
  });

  it("whatever ends the call, the result stays within the size it was measured against", async () => {
    for (const calls of [2, 3]) {
      for (let n = 500; n <= 1_500; n += 7) {
        const read = fakeReader({
          a: entry("a", "x".repeat(5_000)),
          b: entry("b", "y".repeat(n)),
          c: toolError("too_many_requests", "Too many note reads right now. Wait a moment before reading more."),
          d: entry("d", "z"),
        });
        const out = await run({ note_id: "n1", section_ids: ["a", "b", "c", "d"] }, read, budget(6_500, calls), 8_000);
        expect(out.kind, `${calls} ${n}`).toBe("ok");
        expect(contentOf(out).length, `${calls} ${n}`).toBeLessThanOrEqual(6_500);
      }
    }
  });

  it("a stop code on the last read after a cut section, where `more` is already the longest, still stays within the size measured", async () => {
    for (let n = 1; n <= 2_500; n += 3) {
      const read = fakeReader({
        a: { ...entry("a", "x".repeat(4_000)), truncated: true, nextOffset: 4_000 },
        b: entry("b", "y".repeat(n)),
        c: toolError("too_many_requests", "Too many note reads right now. Wait a moment before reading more."),
        d: entry("d", "z"),
      });
      const out = await run({ note_id: "n1", section_ids: ["a", "b", "c", "d"] }, read, budget(6_500, 3), 8_000);
      expect(contentOf(out).length, `${n}`).toBeLessThanOrEqual(6_500);
    }
  });

  it("a first section larger than what is left: budget_exhausted", async () => {
    const out = await run({ note_id: "n1", section_ids: ["a", "b"] }, fakeReader({ a: entry("a", "x".repeat(5_000)), b: second }), budget(4_000, 24));
    expect(out).toEqual({ kind: "budget_exhausted" });
  });

  it("a first section larger than the per-call size but within the budget is still sent", async () => {
    const out = await run({ note_id: "n1", section_ids: ["a"] }, fakeReader({ a: entry("a", "x".repeat(9_000)) }), budget(40_000, 24), 8_000);
    expect(out).toMatchObject({ kind: "ok", count: 1, calls: 1 });
  });
});

describe("errors from a section read", () => {
  const replies = { a: entry("a", "## A\n\nOne."), b: entry("b", "## B\n\nTwo."), d: entry("d", "## D\n\nFour.") };

  it("the third id is not found: the first two are sent, the rest held back with the code, and SPLIT", async () => {
    const read = fakeReader({ ...replies, c: toolError("not_found", NOT_FOUND_MESSAGE) });
    const out = await run({ note_id: "n1", section_ids: ["a", "b", "c", "d"] }, read, budget(40_000, 24));
    expect(read).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ kind: "ok", count: 2, calls: 3 });
    const body = JSON.parse(contentOf(out));
    expect(body.sections.map((s: { id: string }) => s.id)).toEqual(["a", "b"]);
    expect(body.notSent).toEqual(["c", "d"]);
    expect(body.code).toBe("not_found");
    expect(body.more).toBe(NOT_SENT_SPLIT);
    expect(Object.keys(body)).toEqual(["sections", "notSent", "more", "code", "lastEdited", "note"]);
  });

  it("the first id is not found: the whole call is refused, with no sections", async () => {
    const read = fakeReader({ ...replies, a: toolError("not_found", NOT_FOUND_MESSAGE) });
    const out = await run({ note_id: "n1", section_ids: ["a", "b"] }, read, budget(40_000, 24));
    expect(read).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ kind: "refused", content: refusalContent("not_found", NOT_FOUND_MESSAGE), reason: "not_found", calls: 1 });
  });

  it("a section not in the note is listed with its code and the rest are read", async () => {
    const read = fakeReader({ ...replies, c: toolError("section_not_found", "No section with that id.") });
    const out = await run({ note_id: "n1", section_ids: ["a", "c", "b"] }, read, budget(40_000, 24));
    expect(out).toMatchObject({ kind: "ok", count: 2, calls: 3 });
    expect(JSON.parse(contentOf(out)).sections).toEqual([replies.a, { id: "c", code: "section_not_found" }, replies.b]);
  });

  it("every id not in the note: the recorded result, refused as section_not_found", async () => {
    const r = parsed("section_not_found");
    const read = fakeReader({ "ead5...": toolError("section_not_found", "No section with that id.") });
    const out = await run({ note_id: noteIdOf(r), section_ids: ["ead5..."] }, read, budget(40_000, 24));
    expect(out).toEqual({ kind: "refused", content: withLinkText(rec.toolResults.section_not_found), reason: "section_not_found", calls: 1 });
  });
});

describe("arguments", () => {
  const replies = { a: entry("a", "## A\n\nOne."), b: entry("b", "## B\n\nTwo.") };
  const schema = chatToolSchemas({ searchLimit: 10, listNotesLimit: 5, listChars: 8_000 }, { hasExtractor: true }).read_note_section;

  it("a repeated id is read once, in the order first given", async () => {
    const read = fakeReader(replies);
    const out = await run({ note_id: "n1", section_ids: ["b", "a", "b"] }, read, budget(40_000, 24));
    expect(read.mock.calls.map(c => c[0].section_id)).toEqual(["b", "a"]);
    expect(out).toMatchObject({ kind: "ok", count: 2, calls: 2 });
  });

  it("`offset` with two ids: invalid_arguments, nothing read", async () => {
    const read = fakeReader(replies);
    const out = await run({ note_id: "n1", section_ids: ["a", "b"], offset: 4_000 }, read, budget(40_000, 24));
    expect(read).not.toHaveBeenCalled();
    expect(out).toEqual({ kind: "refused", content: refusalContent("invalid_arguments", OFFSET_NEEDS_ONE_ID_MESSAGE), reason: "invalid_arguments", calls: 0 });
  });

  it("`offset` with one id, given twice, is still one id and is passed on", async () => {
    const read = fakeReader(replies);
    await run({ note_id: "n1", section_ids: ["a", "a"], offset: 4_000 }, read, budget(40_000, 24));
    expect(read.mock.calls.map(c => c[0])).toEqual([{ note_id: "n1", section_id: "a", offset: 4_000 }]);
  });

  it("without `offset` none is passed on", async () => {
    const read = fakeReader(replies);
    await run({ note_id: "n1", section_ids: ["a"] }, read, budget(40_000, 24));
    expect(read.mock.calls.map(c => c[0])).toEqual([{ note_id: "n1", section_id: "a" }]);
  });

  it("`section_id` alone is read as one id and isn't reported as ignored", async () => {
    const normalized = normalizeSectionArgs({ note_id: "n1", section_id: "a", extra: 1 });
    expect(normalized).toEqual({ args: { note_id: "n1", extra: 1, section_ids: ["a"] } });
    if ("message" in normalized) return;
    expect(ignoredArguments(schema, normalized.args)).toEqual(["extra"]);
    const read = fakeReader(replies);
    const out = await run({ note_id: "n1", section_ids: (normalized.args as { section_ids: string[] }).section_ids }, read, budget(40_000, 24));
    expect(read).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ kind: "ok", count: 1 });
  });

  it("both forms given: refused with the fixed sentence", () => {
    expect(normalizeSectionArgs({ note_id: "n1", section_id: "a", section_ids: ["b"] })).toEqual({ message: BOTH_SECTION_FORMS_MESSAGE });
  });

  it("arguments that aren't an object, or have no `section_id`, pass through unchanged", () => {
    for (const a of [null, [1], "x", { note_id: "n1", section_ids: ["a"] }, { note_id: "n1", section_id: 3 }]) expect(normalizeSectionArgs(a)).toEqual({ args: a });
  });
});

describe("no read after a stop", () => {
  const four = ["a", "b", "c", "d"];
  const replies = Object.fromEntries(four.map(id => [id, entry(id, `## ${id}\n\nText.`)]));

  it("aborted while the first section is being read: rejects with AbortError, nothing more is read", async () => {
    const controller = new AbortController();
    const read = vi.fn<SectionReader>(async a => {
      controller.abort();
      return mcpSection(replies[a.section_id]!);
    });
    const err = await run({ note_id: "n1", section_ids: four }, read, budget(40_000, 24), 8_000, [], controller.signal).catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("aborted before the call: rejects, nothing read", async () => {
    const controller = new AbortController();
    controller.abort();
    const read = fakeReader(replies);
    await expect(run({ note_id: "n1", section_ids: four }, read, budget(40_000, 24), 8_000, [], controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(read).not.toHaveBeenCalled();
  });

  it("not aborted: all four are read", async () => {
    const read = fakeReader(replies);
    await expect(run({ note_id: "n1", section_ids: four }, read, budget(40_000, 24))).resolves.toMatchObject({ kind: "ok", count: 4 });
    expect(read).toHaveBeenCalledTimes(4);
  });

  const LIMITS: LoopLimits = { maxSteps: 4, timeoutMs: 10_000, idleMs: 5_000, stepTextChars: 1_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 4_194_304 };
  const TOOLS = [{ name: "read_note_section", description: "d", parameters: { type: "object", properties: {} } }];

  it.each([
    ["aborted", {}],
    ["time_limit", { timeoutMs: 500, idleMs: 400 }],
  ] as const)("the loop ends %s, not internal, when a stop comes while a section is read", async (code, limits) => {
    const client = new AbortController();
    const read = vi.fn<SectionReader>(async a => {
      if (code === "aborted") client.abort();
      else await new Promise(r => setTimeout(r, 900));
      return mcpSection(replies[a.section_id]!);
    });
    const executor: ChatToolExecutor = {
      has: () => true,
      run: async (_n, a, b, s): Promise<ChatToolOutcome> => {
        const o = await runReadSections(a as ReadSectionsArgs, read, b, 8_000, [], s);
        return o.kind === "budget_exhausted" || o.kind === "held_back" ? o : { kind: o.kind, content: o.content, calls: o.calls, display: { kind: "list", count: 0 } };
      },
    };
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("read_note_section", { note_id: "n1", section_ids: four }) : textReply("late")));
    const result = await runChatLoop(loopInput({
      upstream: { baseUrl: up.baseUrl, model: "m", hasStoredKey: false },
      system: "sys",
      history: [],
      user: "question",
      preloadedToolChars: 0,
      tools: TOOLS,
      executor,
      limits: { ...LIMITS, ...limits },
      signal: client.signal,
      chargeStep: () => true,
      emit: () => undefined,
    }));
    expect(result).toMatchObject({ status: "stopped", code, answer: "" });
    expect(result.internalError).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(up.requests).toHaveLength(1);
  });
});

describe("several parts of a file in one call", () => {
  const PARTS = 240;
  const filePart = (id: string, text: string, o: { truncated?: boolean; next?: string | null } = {}): CallToolResult => {
    const number = Number(id.slice(1));
    return toolResult({
      attachment: { spaceItemId: "f", name: "report.pdf", mimeType: "application/pdf", status: "done", parts: PARTS },
      part: { id, kind: "page", number, format: "text", source: "text_layer", text },
      truncated: o.truncated ?? false,
      nextOffset: o.truncated ? text.length : null,
      nextSectionId: o.next === undefined ? `p${number + 1}` : o.next,
    });
  };
  const runParts = (ids: string[], replies: (id: string) => CallToolResult, b: ChatToolBudget, ignored: string[] = []) => {
    const read = vi.fn(async (id: string) => replies(id));
    return { read, out: runReadFileParts(ids, read, b, ignored, signal()) };
  };
  const contentOfParts = (o: Awaited<ReturnType<typeof runReadFileParts>>) => {
    if (o.kind === "budget_exhausted" || o.kind === "held_back") throw new Error(o.kind);
    return JSON.parse(o.content) as Record<string, unknown> & { parts: Array<Record<string, unknown>> };
  };

  it("sends the parts in order, what the file is once, and where to go on", async () => {
    const { read, out } = runParts(["p1", "p2", "p3"], id => filePart(id, `text ${id}`), budget(40_000, 24), ["limit"]);
    const r = await out;
    expect(r).toMatchObject({ kind: "ok", calls: 3 });
    expect(read.mock.calls.map(c => c[0])).toEqual(["p1", "p2", "p3"]);
    expect(contentOfParts(r)).toEqual({
      attachment: { spaceItemId: "f", name: "report.pdf", mimeType: "application/pdf", status: "done", parts: PARTS },
      parts: ["p1", "p2", "p3"].map((id, i) => ({ id, kind: "page", number: i + 1, format: "text", source: "text_layer", text: `text ${id}`, truncated: false, nextOffset: null })),
      nextSectionId: "p4",
      note: "Cite this file in plain text, never as a link: (report.pdf, page 3).",
      ignoredArguments: ["limit"],
    });
  });

  it("what doesn't fit is listed, not lost, and the result stays within the budget", async () => {
    const r = await runParts(["p1", "p2", "p3", "p4"], id => filePart(id, "x".repeat(4_000)), budget(10_000, 24)).out;
    const b = contentOfParts(r);
    expect(b.parts.map(p => p.id)).toEqual(["p1", "p2"]);
    expect(b.notSent).toEqual(["p3", "p4"]);
    expect(b).not.toHaveProperty("nextSectionId");
    expect(b.more).toBe(NOT_SENT_BUDGET.room);
    expect(JSON.stringify(b).length).toBeLessThanOrEqual(10_000);
    // The part that didn't fit was read, and so counts as a call, but isn't among the ones sent.
    expect(r).toMatchObject({ calls: 3 });
    expect(r.kind === "ok" && r.read.map(s => s.part.id)).toEqual(["p1", "p2"]);
  });

  it("ten full pages aren't cut at the size of a list result", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `p${i + 1}`);
    expect(contentOfParts(await runParts(ids, id => filePart(id, "x".repeat(4_000)), budget(60_000, 24)).out).parts).toHaveLength(10);
  });

  it("of more than ten, the first ten are read and the rest listed in order, also in what is measured", async () => {
    const ids = Array.from({ length: 13 }, (_, i) => `p${i + 2}`);
    const { read, out } = runParts(ids, id => filePart(id, "x"), budget(60_000, 24));
    const r = await out;
    expect(read.mock.calls.map(c => c[0])).toEqual(ids.slice(0, 10));
    expect(r).toMatchObject({ kind: "ok", calls: 10 });
    expect(contentOfParts(r)).toMatchObject({ notSent: ids.slice(10), more: NOT_SENT_FILE_PARTS });
    expect(contentOfParts(r)).not.toHaveProperty("nextSectionId");
    expect(contentOfParts(await runParts(ids, id => filePart(id, "x"), budget(60_000, 10)).out)).toMatchObject({ notSent: ids.slice(10), more: NOT_SENT_BUDGET.calls });
    const many = Array.from({ length: 200 }, (_, i) => `p${i + 1}`);
    const tight = await runParts(many, id => filePart(id, "x".repeat(1_000)), budget(6_000, 24)).out;
    expect(tight.kind === "ok" && tight.content.length).toBeLessThanOrEqual(6_000);
    expect([...contentOfParts(tight).parts.map(p => p.id), ...(contentOfParts(tight).notSent as string[])]).toEqual(many);
  });

  it("each part is a call: with two left, two are read", async () => {
    const { read, out } = runParts(["p1", "p2", "p3"], id => filePart(id, "x"), budget(40_000, 2));
    expect(contentOfParts(await out)).toMatchObject({ notSent: ["p3"], more: NOT_SENT_BUDGET.calls });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("an unknown part has its own mark; a refusal halfway lists the rest", async () => {
    const missing = contentOfParts(await runParts(["p1", "p999", "p2"], id => (id === "p999" ? toolError("section_not_found", "No such part.") : filePart(id, "x")), budget(40_000, 24)).out);
    expect(missing.parts[1]).toEqual({ id: "p999", code: "section_not_found" });
    expect(missing.nextSectionId).toBe("p3");
    const halfway = contentOfParts(await runParts(["p1", "p2", "p3"], id => (id === "p2" ? toolError("too_many_requests", "Slow down.") : filePart(id, "x")), budget(40_000, 24)).out);
    expect(halfway).toMatchObject({ notSent: ["p2", "p3"], code: "too_many_requests", more: NOT_SENT_FILE_PARTS });
  });

  it("refused at the first part, with the reader's own error; nothing fits: the budget is used up", async () => {
    const error = toolError("not_extracted", "Not yet.", { status: "pending" });
    expect(await runParts(["p1", "p2"], () => error, budget(40_000, 24)).out).toMatchObject({ kind: "refused", calls: 1, error });
    expect(await runParts(["p1", "p2"], id => filePart(id, "x".repeat(4_000)), budget(1_000, 24)).out).toEqual({ kind: "budget_exhausted" });
  });

  describe("when reads aren't counted", () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `p${from + i}`);
    const free = (chars: number): ChatToolBudget => ({ chars, calls: Infinity });
    const sentIds = (r: Awaited<ReturnType<typeof runReadFileParts>>) => contentOfParts(r).parts.map(p => p.id);

    it("up to 50 parts are read, the rest listed for the next call", async () => {
      const { read, out } = runParts(ids(1, 60), id => filePart(id, "x"), free(400_000));
      const r = await out;
      expect(read).toHaveBeenCalledTimes(50);
      expect(sentIds(r)).toEqual(ids(1, 50));
      expect(contentOfParts(r)).toMatchObject({ notSent: ids(51, 60), more: NOT_SENT_FILE_PARTS });
      expect(r).not.toHaveProperty("cut");
    });

    it("past ten, only as many as take half of the room, by their real length", async () => {
      const r = await runParts(ids(1, 50), id => filePart(id, "x".repeat(4_000)), free(120_000)).out;
      expect(sentIds(r)).toEqual(ids(1, 14));
      expect(r.kind === "ok" && r.content.length).toBeLessThanOrEqual(60_000);
      expect(contentOfParts(r)).toMatchObject({ notSent: ids(15, 50), more: NOT_SENT_FILE_PARTS });
      expect(r).not.toHaveProperty("cut");
    });

    it("ten are read when they fit, though they take more than half; an eleventh isn't looked up", async () => {
      const { read, out } = runParts(ids(1, 50), id => filePart(id, "x".repeat(4_000)), free(50_000));
      expect(sentIds(await out)).toEqual(ids(1, 10));
      expect(read).toHaveBeenCalledTimes(10);
    });

    it("with little room left, fewer than ten, and the reason is the room", async () => {
      const r = await runParts(ids(1, 50), id => filePart(id, "x".repeat(4_000)), free(20_000)).out;
      expect(sentIds(r)).toEqual(ids(1, 4));
      expect(r).toMatchObject({ cut: "room" });
    });

    it("no more than the step may still bring back: the rest is for the next call, not out of reach", async () => {
      const big = (id: string) => filePart(id, "x".repeat(4_000));
      const r = await runParts(ids(1, 50), big, { ...free(400_000), stepChars: 10_000 }).out;
      expect(sentIds(r)).toEqual(["p1", "p2"]);
      expect(contentOfParts(r)).toMatchObject({ notSent: ids(3, 50), more: NOT_SENT_FILE_PARTS });
      expect(r).not.toHaveProperty("cut");
      expect(await runParts(ids(1, 5), big, { ...free(400_000), stepChars: 3_000 }).out).toEqual({ kind: "held_back" });
      expect(await runParts(ids(1, 5), big, { ...free(2_000), stepChars: 3_000 }).out).toEqual({ kind: "budget_exhausted" });
    });

    it("past ten, only while the person's reads allow it", async () => {
      let left = 13;
      const read = vi.fn(async (id: string) => {
        left -= 1;
        return filePart(id, "x");
      });
      const r = await runReadFileParts(ids(1, 50), read, free(400_000), [], signal(), () => left > 0);
      expect(sentIds(r)).toEqual(ids(1, 13));
      expect(contentOfParts(r)).toMatchObject({ notSent: ids(14, 50), more: NOT_SENT_FILE_PARTS });
      left = 0;
      expect(sentIds(await runReadFileParts(ids(1, 50), read, free(400_000), [], signal(), () => left > 0))).toEqual(ids(1, 10));
    });
  });

  it("ids past the file's last part are marked without being looked up, also with no calls left", async () => {
    const { read, out } = runParts(["p1", "p2", "p3", "p4"], id => filePart(id, "x", { next: id === "p2" ? null : undefined }), budget(40_000, 2));
    const r = await out;
    expect(read).toHaveBeenCalledTimes(2);
    expect(contentOfParts(r).parts.slice(2)).toEqual(["p3", "p4"].map(id => ({ id, code: "section_not_found" })));
    expect(contentOfParts(r)).not.toHaveProperty("notSent");
    expect(r).not.toHaveProperty("cut");
  });

  it("ids past the file's last part aren't listed for a next call, and count toward the size of the result", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `p${i + 1}`);
    const eightPages = (chars: number) => runParts(ids, id => filePart(id, "x".repeat(2_000), { next: id === "p8" ? null : undefined }), { chars, calls: Infinity }).out;
    const r = await eightPages(400_000);
    expect(r).toMatchObject({ kind: "ok", notSent: [] });
    expect(contentOfParts(r)).toMatchObject({ nextSectionId: null });
    for (let chars = 16_000; chars < 20_000; chars += 100) {
      const tight = await eightPages(chars);
      expect(tight.kind === "ok" && tight.content.length).toBeLessThanOrEqual(chars);
    }
  });

  it("ranges are expanded in place; one that is backwards, mixed or too long is refused", () => {
    const of = (...section_ids: string[]) => normalizePartArgs({ space_item_id: "f", section_ids });
    expect(of("p3-5", "p1", "p4-p6")).toEqual({ args: { space_item_id: "f" }, partIds: ["p3", "p4", "p5", "p1", "p6"] });
    expect(of("sec7-7")).toEqual({ args: { space_item_id: "f", section_id: "sec7" } });
    expect(of("p1-200")).toMatchObject({ partIds: { length: 200 } });
    expect(of("p1-201")).toEqual({ message: TOO_MANY_PARTS_MESSAGE });
    expect(of("p1-150", "p200-260")).toEqual({ message: TOO_MANY_PARTS_MESSAGE });
    expect(of("p1-999999")).toEqual({ message: TOO_MANY_PARTS_MESSAGE });
    expect(of("p5-3")).toEqual({ message: RANGE_INVALID_MESSAGE });
    expect(of("p1-s3")).toEqual({ message: RANGE_INVALID_MESSAGE });
    const schema = chatToolSchemas({ searchLimit: 10, listNotesLimit: 5, listChars: 8_000 }, { hasExtractor: true }).read_note_attachment;
    expect(["p11-60", "p11-p60", "p1"].map(id => schema.safeParse({ section_ids: [id] }).success)).toEqual([true, true, true]);
    expect(["p11-", "11-60", "p0-3", "p1-2-3"].map(id => schema.safeParse({ section_ids: [id] }).success)).toEqual([false, false, false, false]);
  });

  it("arguments: one id is the single form, two forms and an offset for several are refused", () => {
    expect(normalizePartArgs({ space_item_id: "f", section_ids: ["p1", "p1"], offset: 5 })).toEqual({ args: { space_item_id: "f", section_id: "p1", offset: 5 } });
    expect(normalizePartArgs({ space_item_id: "f", section_ids: ["p2", "p1", "p2"] })).toEqual({ args: { space_item_id: "f" }, partIds: ["p2", "p1"] });
    expect(normalizePartArgs({ space_item_id: "f", section_id: "p1" })).toEqual({ args: { space_item_id: "f", section_id: "p1" } });
    expect(normalizePartArgs({ section_id: "p1", section_ids: ["p2"] })).toEqual({ message: BOTH_PART_FORMS_MESSAGE });
    expect(normalizePartArgs({ section_ids: ["p1", "p2"], offset: 0 })).toEqual({ message: OFFSET_NEEDS_ONE_ID_MESSAGE });
  });
});

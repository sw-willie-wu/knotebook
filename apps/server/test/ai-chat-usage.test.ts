import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import type { ChatConversationDto, ChatEndEvent } from "@knotebook/shared";
import { CONDENSE_SYSTEM, SUMMARY_INTRO } from "../src/ai/chat/condense-strings.js";
import type { StoredUsage } from "../src/ai/chat/stored-usage.js";
import { toolCheckFingerprint } from "../src/ai/chat/tool-check.js";
import { aiConversationSummaries, aiMessages, aiModels, aiProviders } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { chatApp, until, type ChatEvent, type ChatModel } from "./ai-chat-helpers.js";
import { cookieOf, seedUser } from "./group-helpers.js";
import { seedLibraryFileWithText } from "./reference-text-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { callReply, textReply, writeSse, type ChatRequestBody } from "./unit/chat-upstream-fake.js";

const SUMMARY = "Asked\n- when to harvest\nFound\n- in May";
const isSummaryRequest = (b: ChatRequestBody) => b.messages[0]!.content === CONDENSE_SYSTEM;
const reports = (prompt_tokens: number) => ({ choices: [], usage: { prompt_tokens } });
const fail = (res: http.ServerResponse) => {
  res.writeHead(500);
  res.end("{}");
};

async function scene(o: { rateLimit?: number; extractor?: boolean } = {}) {
  const logs: string[] = [];
  const aiChat = new FixedWindowLimiter({ limit: o.rateLimit ?? 1_000, windowMs: 600_000 });
  const s = await chatApp({
    limiters: { aiChat } as Partial<Limiters>,
    ...(o.extractor ? { extractor: true } : {}),
    app: { logger: { level: "info", stream: { write: (chunk: string) => void logs.push(chunk) } } },
  });
  const { db } = s.ctx;
  const alice = await seedUser(db);
  const [model] = await db.select().from(aiModels);
  const setContext = (contextTokens: number | null) => db.update(aiModels).set({ contextTokens });
  /** Summaries go to `summary`, everything else to `answer`. */
  const models = (summary: ChatModel, answer: ChatModel = (_b, res) => writeSse(res, textReply("Fine."))) => s.setModel((b, res, n) => (isSummaryRequest(b) ? summary : answer)(b, res, n));
  const summarizes: ChatModel = (_b, res) => writeSse(res, textReply(SUMMARY));
  /** One exchange per size; each text begins with its own name. */
  const conversation = async (sizes: number[], more: Partial<typeof aiMessages.$inferInsert> = {}) => {
    const id = await s.create(alice);
    if (sizes.length > 0) {
      await db.insert(aiMessages).values(
        sizes.flatMap((size, i) => [
          { conversationId: id, seq: i * 2 + 1, role: "user", text: `question-${i}`, status: "complete" },
          { conversationId: id, seq: i * 2 + 2, role: "assistant", text: `answer-${i} `.padEnd(size, "x"), status: "complete", ...more },
        ]),
      );
    }
    return id;
  };
  const read = async (id: string) => (await s.call(alice, "GET", `/api/ai/chat/conversations/${id}`)).json() as ChatConversationDto;
  const ask = async (id: string, question = "And now?") => {
    const from = s.up.requests.length;
    const { res, events } = await s.ask(alice, id, question);
    expect(res.statusCode, res.body).toBe(200);
    return { events, end: events.at(-1)!.data as unknown as ChatEndEvent, requests: s.up.requests.slice(from) };
  };
  const rows = (id: string) => db.select().from(aiMessages).where(eq(aiMessages.conversationId, id)).orderBy(asc(aiMessages.seq));
  const summaries = () => db.select().from(aiConversationSummaries);
  /** How long the conversation has to be to take the first request of a question of 8 characters to 80%, in a site without a context size. */
  const charsTo80 = async () => {
    models(summarizes);
    const { end } = await ask(await conversation([]), "And now?");
    return Math.floor(end.usage!.limit * 0.8) - end.usage!.parts.fixed - "And now?".length;
  };
  return { ...s, db, alice, model: model!, setContext, models, summarizes, conversation, read, ask, rows, summaries, charsTo80, log: () => logs.join("") };
}
const kinds = (requests: ChatRequestBody[]) => requests.map(b => (isSummaryRequest(b) ? "summary" : "answer"));
const sent = (b: ChatRequestBody) => JSON.stringify(b.messages);
const condensing = (events: ChatEvent[]) => events.filter(e => e.event === "activity" && e.data.state === "condensing").length;
// The questions add up to 20 characters.
const TWO_QUESTIONS = "question-0question-1".length;

describe("without a context size", () => {
  it("below 80% the whole conversation goes out, in one request that asks for no usage; at 80% it is condensed first", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    // Room for the longest closing message is counted before it is known whether one is needed.
    const below = await s.ask(await s.conversation([20_000, room - TWO_QUESTIONS - 20_000 - 1_000]));
    expect(kinds(below.requests)).toEqual(["answer"]);
    expect(below.requests[0]!.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "user", "assistant", "user"]);
    expect(below.requests[0]).not.toHaveProperty("stream_options");
    expect(condensing(below.events)).toBe(0);
    expect(below.end.usage).toMatchObject({ unit: "char", reported: false, condense: "ready" });
    expect(below.end.usage).not.toHaveProperty("summary");
    expect(below.end.usage!.total / below.end.usage!.limit).toBeGreaterThan(0.78);

    const id = await s.conversation([20_000, room - TWO_QUESTIONS - 20_000]);
    const at = await s.ask(id);
    expect(kinds(at.requests)).toEqual(["summary", "answer"]);
    expect(at.requests[0]!.messages).toHaveLength(2);
    expect(at.requests[0]).not.toHaveProperty("tools");
    expect(sent(at.requests[1]!)).toContain(SUMMARY_INTRO);
    expect(sent(at.requests[1]!)).toContain("question-1");
    for (const old of ["question-0", "answer-0"]) expect(sent(at.requests[1]!)).not.toContain(old);
    expect(condensing(at.events)).toBe(1);
    expect(at.events.map(e => e.event)[0]).toBe("conversation");
    expect(at.end).toMatchObject({ status: "complete", usage: { summary: true, condense: "ready" } });

    const stored = await s.read(id);
    expect(stored.messages.map(m => m.text.slice(0, 10))).toEqual(["question-0", "answer-0 x", "question-1", "answer-1 x", "And now?", "Fine."]);
    expect(stored.summary).toEqual({ throughMessageId: stored.messages[1]!.id, text: SUMMARY, skipped: 0, sources: [], fileNames: [] });
    expect(stored).not.toHaveProperty("omitted");
    // The log has how it went, not what it says.
    expect(s.log()).toContain('"condensed":"ok"');
    expect(s.log()).not.toContain("harvest");
  });

  it("the usage of `end` is what a reload shows, and its parts add up", async () => {
    const s = await scene();
    s.models(s.summarizes);
    const id = await s.conversation([5_000]);
    const { end } = await s.ask(id);
    expect((await s.read(id)).usage).toEqual(end.usage);
    const { fixed, memory, question, read } = end.usage!.parts;
    expect(fixed + memory + question + read).toBe(end.usage!.total);
    expect({ memory, question, read }).toEqual({ memory: 5_010, question: 8, read: 0 });
  });

  it("reaching 80% while reading condenses between two requests", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    const note = await seedIndexedNote(s.db, { ownerId: s.alice.id }, "Orchard", [{ id: "p0", text: "y".repeat(3_900) }]);
    s.models(s.summarizes, (b, res) => writeSse(res, b.messages.some(m => m.role === "tool") ? textReply("Fine.") : callReply("read_note_section", { note_id: note.id, section_ids: ["_top"] })));
    const r = await s.ask(await s.conversation([20_000, room - TWO_QUESTIONS - 20_000 - 2_000]));
    expect(kinds(r.requests)).toEqual(["answer", "summary", "answer"]);
    expect(sent(r.requests[0]!)).toContain("answer-0");
    expect(sent(r.requests[2]!)).not.toContain("answer-0");
    expect(sent(r.requests[2]!)).toContain("yyyy");
    expect(r.end).toMatchObject({ status: "complete", usage: { summary: true } });
    expect(r.end.usage!.parts.read).toBeGreaterThan(3_900);
  });
});

describe("when condensing fails", () => {
  it("the oldest messages are left out and it is told; the next question doesn't try, the one after it does", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    const id = await s.conversation([20_000, 20_000, room - 40_000]);
    s.models((_b, res) => fail(res));
    const first = await s.ask(id);
    expect(kinds(first.requests)).toEqual(["summary", "answer"]);
    expect(first.end).toMatchObject({ status: "complete", usage: { condense: "ready" } });
    expect(sent(first.requests[1]!)).not.toContain("answer-1");
    expect(sent(first.requests[1]!)).toContain("answer-2");
    const { messages, omitted, summary } = await s.read(id);
    expect(omitted).toEqual({ throughMessageId: messages[3]!.id, count: 4 });
    expect(summary).toBeUndefined();
    expect((await s.rows(id)).at(-1)!.usage).toMatchObject({ condenseFailed: true, omittedThroughSeq: 4 });

    const second = await s.ask(id);
    expect(kinds(second.requests)).toEqual(["answer"]);
    expect((await s.rows(id)).at(-1)!.usage).not.toHaveProperty("condenseFailed");

    s.models(s.summarizes);
    const third = await s.ask(id);
    // Too much for one summary request.
    expect(kinds(third.requests)).toEqual(["summary", "summary", "answer"]);
    expect(await s.read(id)).not.toHaveProperty("omitted");
    expect(await s.summaries()).toMatchObject([{ fromSeq: 1, usage: null }]);
  });

  it("after two failures in a row it is tried again only after five questions, or once it has been done by hand", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    const id = await s.conversation([20_000, 20_000, room - 40_000]);
    s.models((_b, res) => fail(res));
    const tries = async (questions: number) => {
      const out: boolean[] = [];
      for (let i = 0; i < questions; i++) out.push(kinds((await s.ask(id)).requests).includes("summary"));
      return out;
    };
    expect(await tries(9)).toEqual([true, false, true, false, false, false, false, false, true]);
    s.models(s.summarizes);
    expect((await s.call(s.alice, "POST", `/api/ai/chat/conversations/${id}/condense`)).body).toContain('"ok":true');
    await s.db.insert(aiMessages).values([
      { conversationId: id, seq: 101, role: "user", text: "more", status: "complete" },
      { conversationId: id, seq: 102, role: "assistant", text: "x".repeat(30_000), status: "complete" },
      { conversationId: id, seq: 103, role: "user", text: "more", status: "complete" },
      { conversationId: id, seq: 104, role: "assistant", text: "x".repeat(20_000), status: "complete" },
    ]);
    expect(await tries(1)).toEqual([true]);
  });

  it("the person's allowance is used up: the question is still answered", async () => {
    const s = await scene({ rateLimit: 2 });
    const room = await s.charsTo80();
    const r = await s.ask(await s.conversation([20_000, room - 20_000]));
    expect(kinds(r.requests)).toEqual(["answer"]);
    expect(r.end.status).toBe("complete");
    expect(s.log()).toContain('"reason":"rate"');
  });

  it("the database refuses the summary: the question is still answered, and the log has none of it", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    await s.db.execute(sql`alter table ai_conversation_summaries add constraint refused check (through_seq < 0)`);
    const id = await s.conversation([20_000, room - 20_000]);
    const r = await s.ask(id);
    expect(r.end).toMatchObject({ status: "complete", messageId: expect.any(String) });
    expect((await s.rows(id)).at(-1)!.usage).toMatchObject({ condenseFailed: true });
    expect(s.log()).toContain('"reason":"storage"');
    expect(s.log()).not.toContain("harvest");
  });

  it("only one question, however long its answer: nothing was to be condensed and nothing failed", async () => {
    const s = await scene();
    s.models(s.summarizes);
    const id = await s.conversation([39_000]);
    const r = await s.ask(id);
    expect(kinds(r.requests)).toEqual(["answer"]);
    expect(r.end.usage!.limit - r.end.usage!.total).toBeGreaterThanOrEqual(40_000);
    const { usage } = (await s.rows(id)).at(-1)!;
    for (const key of ["condenseFailed", "omittedThroughSeq", "summary"]) expect(usage).not.toHaveProperty(key);
  });
});

describe("time", () => {
  it("stopped while condensing: the question ends as stopped, nothing more is asked and the conversation is free again", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    const id = await s.conversation([20_000, room - 20_000]);
    let waiting = false;
    s.models((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": wait\n\n");
      waiting = true;
    });
    const from = s.up.requests.length;
    const ac = new AbortController();
    const cookie = Object.entries(await cookieOf(s.alice.id)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const res = await fetch(`${s.ctx.baseUrl}/api/ai/chat/questions`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ conversation_id: id, question: "And now?" }), signal: ac.signal });
    expect(res.status).toBe(200);
    await until("the summary request", () => waiting);
    ac.abort();
    await until("the stored answer", async () => (await s.rows(id)).length === 6);
    expect((await s.rows(id)).at(-1)).toMatchObject({ role: "assistant", text: "", status: "stopped", code: "aborted", usage: null });
    expect(kinds(s.up.requests.slice(from))).toEqual(["summary"]);
    expect(await s.summaries()).toEqual([]);
    s.models(s.summarizes);
    await until("the conversation to be free", async () => (await s.ask(id).catch(() => null))?.end.status === "complete");
  });

  const answerWithin = (s: Awaited<ReturnType<typeof scene>>, ms: number) => {
    const { siteLimits } = s.ctx;
    const get = siteLimits.get.bind(siteLimits);
    vi.spyOn(siteLimits, "get").mockImplementation(((key: Parameters<typeof get>[0]) => (key === "aiChatTimeoutMs" ? ms : get(key))) as typeof get);
  };

  it("condensing between two requests takes nothing from the time to answer", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    const note = await seedIndexedNote(s.db, { ownerId: s.alice.id }, "Orchard", [{ id: "p0", text: "y".repeat(3_900) }]);
    const id = await s.conversation([20_000, room - TWO_QUESTIONS - 20_000 - 2_000]);
    answerWithin(s, 2_500);
    s.models(
      (_b, res) => void setTimeout(() => writeSse(res, textReply(SUMMARY)), 3_500),
      (b, res) => writeSse(res, b.messages.some(m => m.role === "tool") ? textReply("Fine.") : callReply("read_note_section", { note_id: note.id, section_ids: ["_top"] })),
    );
    const r = await s.ask(id);
    expect(kinds(r.requests)).toEqual(["answer", "summary", "answer"]);
    expect(r.end).toMatchObject({ status: "complete", usage: { summary: true } });
  });

  it("condensing before the first request takes nothing from the time to answer", async () => {
    const s = await scene();
    const room = await s.charsTo80();
    const id = await s.conversation([20_000, room - 20_000]);
    answerWithin(s, 1_500);
    s.models((_b, res) => void setTimeout(() => writeSse(res, textReply(SUMMARY)), 2_500));
    expect((await s.ask(id)).end).toMatchObject({ status: "complete", usage: { summary: true } });
  });
});

it("three conversations condensed at once keep to their own", async () => {
  const s = await scene();
  const room = await s.charsTo80();
  const waiting: Array<() => void> = [];
  s.models((b, res) => {
    const own = /mark-\d/.exec(sent(b))![0];
    waiting.push(() => writeSse(res, textReply(`Asked\n- ${own}\nFound\n- it`)));
    if (waiting.length === 3) for (const go of waiting) go();
  });
  const ids = await Promise.all([0, 1, 2].map(async n => {
    const id = await s.conversation([20_000, room - 20_000]);
    await s.db.update(aiMessages).set({ text: `mark-${n} ${"x".repeat(19_990)}` }).where(sql`${aiMessages.conversationId} = ${id} and ${aiMessages.seq} = 2`);
    return id;
  }));
  const done = await Promise.all(ids.map(id => s.ask(id)));
  expect(done.map(r => r.end.status)).toEqual(["complete", "complete", "complete"]);
  for (const [n, id] of ids.entries()) expect((await s.read(id)).summary!.text).toBe(`Asked\n- mark-${n}\nFound\n- it`);
});

describe("with a context size", () => {
  it("counts in tokens, by the server's report, and corrects the next estimate of the same model by it, not another's", async () => {
    const s = await scene();
    await s.setContext(65_536);
    const id = await s.conversation([]);
    s.models(s.summarizes, (_b, res) => writeSse(res, [...textReply("Fine."), reports(3_000)]));
    const first = await s.ask(id);
    expect(first.requests[0]).toMatchObject({ stream_options: { include_usage: true } });
    expect(first.end.usage).toMatchObject({ unit: "token", limit: 65_536, total: 3_000, reported: true, condense: "single" });
    const estimated = (u: StoredUsage) => Object.values(u.parts).reduce((n, x) => n + x, 0);
    const stored = (await s.rows(id)).at(-1)!.usage!;
    const ratio = 3_000 / estimated(stored);
    expect(ratio).toBeGreaterThan(1.1);

    s.models(s.summarizes);
    await s.ask(id);
    const second = (await s.rows(id)).at(-1)!.usage!;
    expect(second).toMatchObject({ reported: false, total: Math.round(estimated(second) * ratio) });

    const [provider] = await s.db.select().from(aiProviders);
    await s.db.update(aiModels).set({ isDefault: false });
    await s.db.insert(aiModels).values({ providerId: provider!.id, modelId: "model-b", displayName: "Model B", purpose: "chat", isDefault: true, enabled: true, contextTokens: 32_768, toolCheck: "supported", toolCheckAt: new Date(), toolCheckFingerprint: toolCheckFingerprint(provider!, { modelId: "model-b" }) });
    await s.ask(id);
    const other = (await s.rows(id)).at(-1)!.usage!;
    expect(other).toMatchObject({ limit: 32_768, reported: false, total: estimated(other) });
  });

  it("a smaller model than the conversation was held with: condensed first, and the reference list still has a place", async () => {
    const s = await scene();
    await s.setContext(16_384);
    s.models(s.summarizes);
    const id = await s.conversation([12_000, 12_000]);
    const note = await seedIndexedNote(s.db, { ownerId: s.alice.id }, "Orchard", [{ id: "p0", text: "May" }]);
    await s.call(s.alice, "POST", `/api/ai/chat/conversations/${id}/references`, { targets: [{ kind: "note", noteId: note.id }] });
    const r = await s.ask(id);
    expect(kinds(r.requests)).toEqual(["summary", "answer"]);
    expect(r.requests[1]!.messages.at(-1)!.content).toContain(note.id);
    expect(r.end.usage!.total).toBeLessThanOrEqual(13_107);
  });
});

describe("what a reload shows", () => {
  const USAGE = (o: Partial<StoredUsage> = {}): StoredUsage => ({ unit: "char", limit: 70_000, total: 20_000, reported: false, parts: { fixed: 14_000, memory: 4_000, question: 1_000, read: 1_000 }, modelId: "m", ...o });

  it.each(["room", "calls", "time"] as const)("why reading stopped, per answer; a stored usage of another shape costs nothing but itself: %s", async readCut => {
    const s = await scene();
    const id = await s.conversation([10, 10], { usage: USAGE({ readCut }) });
    expect((await s.read(id)).messages.map(m => m.readCut)).toEqual([undefined, readCut, undefined, readCut]);
    await s.db.update(aiMessages).set({ usage: sql`'{"unit":"page"}'::jsonb` }).where(eq(aiMessages.role, "assistant"));
    const read = await s.read(id);
    expect(read.messages).toHaveLength(4);
    expect(read).not.toHaveProperty("usage");
  });

  it("condensed by hand: that estimate, until an answer with a usage of its own comes after it", async () => {
    const s = await scene();
    s.models(s.summarizes);
    const id = await s.conversation([10, 10], { usage: USAGE() });
    await s.db.insert(aiConversationSummaries).values({ conversationId: id, fromSeq: 1, throughSeq: 2, text: SUMMARY, atSeq: 4, usage: USAGE({ total: 18_000, summary: true }) });
    expect((await s.read(id)).usage).toMatchObject({ total: 18_000, summary: true, estimatedAfterCondensing: true, condense: "done" });
    const { end } = await s.ask(id);
    expect(end.usage).toMatchObject({ summary: true, condense: "ready" });
    expect(end.usage).not.toHaveProperty("estimatedAfterCondensing");
    expect((await s.read(id)).usage).toEqual(end.usage);
  });

  it("a summary names the notes and files behind it that the person can open now, and says how many messages it lacks", async () => {
    const s = await scene({ extractor: true });
    const seen = await seedIndexedNote(s.db, { ownerId: s.alice.id }, "Orchard", [{ id: "p0", text: "May" }]);
    const bob = await seedUser(s.db);
    const hidden = await seedIndexedNote(s.db, { ownerId: bob.id }, "Bob's secret", [{ id: "p0", text: "June" }]);
    const [own, foreign] = [await seedLibraryFileWithText(s.db, { ownerId: s.alice.id }, [{ number: 1, text: "page" }], { fileName: "plan.pdf" }), await seedLibraryFileWithText(s.db, { ownerId: bob.id }, [{ number: 1, text: "page" }], { fileName: "secret.pdf" })];
    const row = (itemId: string, readable: boolean) => ({ step: 1, kind: "reference_file" as const, noteId: null, itemId, readable });
    const id = await s.conversation([10, 10, 10, 10], { sourceNoteIds: [seen.id, hidden.id], readRecord: { rows: [row(own, true), row(own, true), row(foreign, true)] } });
    await s.db.insert(aiConversationSummaries).values({ conversationId: id, fromSeq: 3, throughSeq: 6, text: SUMMARY, atSeq: 8 });
    const read = await s.read(id);
    expect(read.summary).toEqual({ throughMessageId: read.messages[5]!.id, text: SUMMARY, skipped: 2, sources: [{ noteId: seen.id, title: "Orchard" }], fileNames: ["plan.pdf"] });
  });
});

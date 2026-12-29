import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import type { ChatCondenseEndEvent, ChatConversationDto, ChatEndEvent } from "@knotebook/shared";
import { CONDENSE_SYSTEM, SUMMARY_INTRO } from "../src/ai/chat/condense-strings.js";
import type { StoredUsage } from "../src/ai/chat/stored-usage.js";
import { aiConversations, aiConversationSummaries, aiMessages, siteSettings } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { chatApp, parseChatSse, until, type ChatModel } from "./ai-chat-helpers.js";
import { cookieOf, seedUser, type SeededUser } from "./group-helpers.js";
import { textReply, writeSse, type ChatRequestBody } from "./unit/chat-upstream-fake.js";

const SUMMARY = "Asked\n- when to harvest\nFound\n- in May";
const isSummaryRequest = (b: ChatRequestBody) => b.messages[0]!.content === CONDENSE_SYSTEM;
const summarizes: ChatModel = (_b, res) => writeSse(res, textReply(SUMMARY));
const fail = (res: http.ServerResponse) => {
  res.writeHead(500);
  res.end("{}");
};
/** Answers one summary request and fails the ones after it. */
const onlyOnce = (): ChatModel => {
  let n = 0;
  return (b, res, step) => (n++ === 0 ? summarizes(b, res, step) : fail(res));
};
const USAGE = (o: Partial<StoredUsage> = {}): StoredUsage => ({ unit: "char", limit: 70_000, total: 60_000, reported: false, parts: { fixed: 14_000, memory: 44_000, question: 1_000, read: 1_000 }, modelId: "m", ...o });

async function scene(o: { rateLimit?: number } = {}) {
  const aiChat = new FixedWindowLimiter({ limit: o.rateLimit ?? 1_000, windowMs: 600_000 });
  const s = await chatApp({ limiters: { aiChat } as Partial<Limiters> });
  const { db } = s.ctx;
  const alice = await seedUser(db);
  const models = (summary: ChatModel, answer: ChatModel = (_b, res) => writeSse(res, textReply("Fine."))) => s.setModel((b, res, n) => (isSummaryRequest(b) ? summary : answer)(b, res, n));
  models(summarizes);
  /** One exchange per size; each text begins with its own name. */
  const conversation = async (sizes: number[], more: Partial<typeof aiMessages.$inferInsert> = { usage: USAGE() }) => {
    const id = await s.create(alice);
    await db.insert(aiMessages).values(
      sizes.flatMap((size, i) => [
        { conversationId: id, seq: i * 2 + 1, role: "user", text: `question-${i}`, status: "complete" },
        { conversationId: id, seq: i * 2 + 2, role: "assistant", text: `answer-${i} `.padEnd(size, "x"), status: "complete", ...more },
      ]),
    );
    return id;
  };
  const url = (id: string) => `/api/ai/chat/conversations/${id}/condense`;
  const condense = async (id: string, who: SeededUser = alice) => {
    const res = await s.call(who, "POST", url(id));
    const events = res.statusCode === 200 ? parseChatSse(res.body) : [];
    return { res, events, end: events.at(-1)?.data as unknown as ChatCondenseEndEvent, code: res.statusCode === 200 ? undefined : (res.json() as { error: { code: string } }).error.code };
  };
  const read = async (id: string) => (await s.call(alice, "GET", `/api/ai/chat/conversations/${id}`)).json() as ChatConversationDto;
  /** As the page sends it: no body and no Content-Type. */
  const post = async (id: string, signal: AbortSignal) => {
    const cookie = Object.entries(await cookieOf(alice.id)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    return fetch(`${s.ctx.baseUrl}${url(id)}`, { method: "POST", headers: { cookie }, signal });
  };
  /** The summary request is left open until `finish()`. */
  const holdSummary = () => {
    let held: http.ServerResponse | undefined;
    models((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": wait\n\n");
      held = res;
    });
    return {
      started: () => held !== undefined,
      finish: () => {
        held!.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: SUMMARY }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        held!.end();
      },
    };
  };
  const summaries = () => db.select().from(aiConversationSummaries);
  const rows = (id: string) => db.select().from(aiMessages).where(eq(aiMessages.conversationId, id)).orderBy(asc(aiMessages.seq));
  const row = async (id: string) => (await db.select().from(aiConversations).where(eq(aiConversations.id, id)))[0]!;
  return { ...s, db, alice, models, conversation, condense, read, post, holdSummary, summaries, rows, row };
}

describe("condensing by hand", () => {
  it("condenses all but the latest exchange; a reload shows what `end` said, and nothing else changes", async () => {
    const s = await scene();
    const id = await s.conversation([20_000, 100]);
    const before = { conversation: await s.row(id), messages: await s.rows(id) };
    const res = await s.post(id, AbortSignal.timeout(30_000));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const events = parseChatSse(await res.text());
    expect(events.map(e => e.event)).toEqual(["activity", "end"]);
    expect(events[0]!.data).toEqual({ state: "condensing" });
    const end = events[1]!.data as unknown as ChatCondenseEndEvent;
    const stored = await s.read(id);
    expect(end).toEqual({ ok: true, usage: stored.usage, summary: stored.summary });
    expect(stored.summary).toEqual({ throughMessageId: stored.messages[1]!.id, text: SUMMARY, skipped: 0, sources: [], fileNames: [] });
    expect(stored.usage).toMatchObject({ unit: "char", limit: 70_000, reported: false, summary: true, estimatedAfterCondensing: true, condense: "done" });
    const { fixed, memory, question, read } = stored.usage!.parts;
    expect({ fixed, question, read }).toEqual({ fixed: 14_000, question: 1_000, read: 1_000 });
    expect(memory).toBeLessThan(1_000);
    expect(memory).toBeGreaterThan(100);
    expect(stored.usage!.total).toBe(fixed + memory + question + read);
    expect({ conversation: await s.row(id), messages: await s.rows(id) }).toEqual(before);

    const again = await s.condense(id);
    expect([again.res.statusCode, again.code]).toEqual([409, "nothing_to_condense"]);
  });

  it("with only one batch done it says ok, and can be pressed again", async () => {
    const s = await scene();
    const id = await s.conversation([20_000, 20_000, 20_000, 100]);
    s.models(onlyOnce());
    const first = await s.condense(id);
    expect(first.end).toMatchObject({ ok: true, usage: { condense: "ready" } });
    expect(await s.summaries()).toMatchObject([{ throughSeq: 4 }]);
    s.models(summarizes);
    expect((await s.condense(id)).end).toMatchObject({ ok: true, usage: { condense: "done" } });
  });

  it("the allowance covers one batch: the request itself pays for it", async () => {
    const s = await scene({ rateLimit: 1 });
    const id = await s.conversation([20_000, 20_000, 20_000, 100]);
    expect((await s.condense(id)).end).toMatchObject({ ok: true, usage: { condense: "ready" } });
    const next = await s.condense(id);
    expect([next.res.statusCode, next.code]).toEqual([429, "too_many_requests"]);
    // Refused without keeping the conversation.
    expect((await s.condense(id)).code).toBe("too_many_requests");
  });

  it("nothing done: it says not ok and nothing is stored", async () => {
    const s = await scene();
    const id = await s.conversation([20_000, 100]);
    s.models((_b, res) => writeSse(res, textReply("I can't.")));
    expect((await s.condense(id)).end).toEqual({ ok: false });
    expect(await s.summaries()).toEqual([]);
    s.models(summarizes);
    expect((await s.condense(id)).end).toMatchObject({ ok: true });
  });

  it("refused when there is nothing to condense, at no cost to the allowance", async () => {
    const s = await scene({ rateLimit: 1 });
    const single = await s.conversation([100]);
    const older = await s.conversation([100, 100], {});
    for (const id of [single, older, single]) {
      const r = await s.condense(id);
      expect([r.res.statusCode, r.code]).toEqual([409, "nothing_to_condense"]);
    }
    expect((await s.condense(await s.conversation([100, 100]))).res.statusCode).toBe(200);
  });

  it("another person's conversation, a bad id and chat turned off are 404", async () => {
    const s = await scene();
    const id = await s.conversation([100, 100]);
    const bob = await seedUser(s.db);
    for (const r of [await s.condense(id, bob), await s.condense("nope")]) expect([r.res.statusCode, r.code]).toEqual([404, "not_found"]);
    await s.db.update(siteSettings).set({ aiChatEnabled: false });
    expect((await s.condense(id)).res.statusCode).toBe(404);
    expect(await s.summaries()).toEqual([]);
  });
});

describe("the conversation is held", () => {
  it("while condensing, it takes no question and can't be deleted or condensed again", async () => {
    const s = await scene();
    const id = await s.conversation([100, 100]);
    const held = s.holdSummary();
    const running = s.condense(id);
    await until("the summary request", held.started);
    expect((await s.condense(id)).code).toBe("chat_busy");
    expect((await s.ask(s.alice, id, "And now?")).res.json()).toMatchObject({ error: { code: "chat_busy" } });
    expect((await s.call(s.alice, "DELETE", `/api/ai/chat/conversations/${id}`)).statusCode).toBe(409);
    held.finish();
    expect((await running).end).toMatchObject({ ok: true });
    s.models(summarizes);
    expect((await s.ask(s.alice, id, "And now?")).res.statusCode).toBe(200);
  });

  it("while answering, it can't be condensed; another conversation counts against the same limit", async () => {
    const s = await scene();
    const [first, second] = [await s.conversation([100, 100]), await s.conversation([100, 100])];
    const get = s.ctx.siteLimits.get.bind(s.ctx.siteLimits);
    vi.spyOn(s.ctx.siteLimits, "get").mockImplementation(((key: Parameters<typeof get>[0]) => (key === "aiChatAnsweringPerUser" ? 1 : get(key))) as typeof get);
    const held = s.holdNext();
    const asked = s.ask(s.alice, first, "And now?");
    await until("the answer to start", held.started);
    expect((await s.condense(first)).code).toBe("chat_busy");
    const other = await s.condense(second);
    expect(other.res.json()).toMatchObject({ error: { code: "chat_answering_limit", answering: [{ id: first }] } });
    held.finish();
    await asked;
  });

  it("closing the connection stops it, stores nothing and frees the conversation", async () => {
    const s = await scene();
    const id = await s.conversation([100, 100]);
    const held = s.holdSummary();
    const ac = new AbortController();
    const res = await s.post(id, ac.signal);
    expect(res.status).toBe(200);
    await until("the summary request", held.started);
    ac.abort();
    s.models(summarizes);
    await until("the conversation to be free", async () => (await s.call(s.alice, "POST", `/api/ai/chat/conversations/${id}/condense`)).statusCode === 200);
    expect(await s.summaries()).toHaveLength(1);
  });
});

describe("the questions after it", () => {
  const ask = async (s: Awaited<ReturnType<typeof scene>>, id: string) => (await s.ask(s.alice, id, "And now?")).events.at(-1)!.data as unknown as ChatEndEvent;

  it("the estimate stays while the next answer is being written and if it is stopped with nothing sent; an answer replaces it", async () => {
    const s = await scene();
    const id = await s.conversation([100, 100]);
    await s.condense(id);
    const estimate = (await s.read(id)).usage;
    await s.db.insert(aiMessages).values([
      { conversationId: id, seq: 5, role: "user", text: "stopped", status: "complete" },
      { conversationId: id, seq: 6, role: "assistant", text: "", status: "stopped", code: "aborted" },
    ]);
    expect((await s.read(id)).usage).toEqual(estimate);
    const held = s.holdNext();
    const asked = ask(s, id);
    await until("the answer to start", held.started);
    expect((await s.read(id)).usage).toMatchObject({ total: estimate!.total, estimatedAfterCondensing: true });
    held.finish();
    const end = await asked;
    expect(end.usage).toMatchObject({ summary: true });
    expect(end.usage).not.toHaveProperty("estimatedAfterCondensing");
    expect((await s.read(id)).usage).toEqual(end.usage);
  });

  it("after a failed condensing, done by hand only in part: the next question condenses the rest", async () => {
    const s = await scene();
    const id = await s.conversation([20_000, 20_000, 25_000, 25_000, 100], { usage: USAGE({ condenseFailed: true }) });
    s.models(onlyOnce());
    expect((await s.condense(id)).end).toMatchObject({ ok: true });
    s.models(summarizes);
    const from = s.up.requests.length;
    const end = await ask(s, id);
    expect(s.up.requests.slice(from).map(isSummaryRequest)).toContain(true);
    expect(JSON.stringify(s.up.requests.at(-1)!.messages)).toContain(SUMMARY_INTRO);
    expect(end.usage).not.toHaveProperty("estimatedAfterCondensing");
    // Condensed again by the question itself: that summary has no usage of its own.
    expect(await s.summaries()).toMatchObject([{ usage: null }]);
    expect((await s.read(id)).usage).toEqual(end.usage);
  });
});

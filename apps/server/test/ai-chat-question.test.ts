import { randomUUID } from "node:crypto";
import type http from "node:http";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { asc, count, eq } from "drizzle-orm";
import { SESSION_COOKIE, type ChatConversationDto, type ChatEndEvent, type NoteReferenceDto } from "@knotebook/shared";
import { QUESTION_LINE, REFERENCES_INTRO } from "../src/ai/chat/context.js";
import { CLOSING_MESSAGE, refusalContent, unknownToolMessage } from "../src/ai/chat/strings.js";
import { toolCheckFingerprint } from "../src/ai/chat/tool-check.js";
import { encryptApiKey } from "../src/ai/crypto.js";
import { hashPassword } from "../src/auth/password.js";
import { signSession } from "../src/auth/session.js";
import { insertSession } from "../src/auth/sessions.js";
import { createAiRuntime } from "../src/ai/runtime.js";
import { aiConversationReferences, aiConversations, aiMessages, aiModels, aiProviders, noteReferences, notes, siteSettings, spaceItems, users } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import type { SiteLimits } from "../src/site-limits/store.js";
import { chatApp } from "./ai-chat-helpers.js";
import { getContent, seedTokenForUser } from "./editing-helpers.js";
import { insertLibraryFile, PDF } from "./extraction-helpers.js";
import { cookieOf, seedNote, seedUser, type SeededUser } from "./group-helpers.js";
import { buildCollabTestApp, buildTestApp, TEST_SESSION_TTL, testConfig } from "./helpers.js";
import { callTool } from "./mcp-folder-helpers.js";
import { seedLibraryFileWithText } from "./reference-text-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import type { Blk } from "./search-doc.js";
import { c, callReply, emptyReply, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./unit/chat-upstream-fake.js";

type Ev = { event: string; data: Record<string, unknown> };
type Model = (body: ChatRequestBody, res: http.ServerResponse, step: number) => void;

const WRITING = { mode: "ask", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true };
const KEEP_ALIVE = ": keep-alive\n\n";
const BLOCKS: Blk[] = [
  { id: "p0", text: "Intro before any heading." },
  { id: "h1aaaaaaaa", type: "heading", level: 2, text: "First" },
  { id: "p1", text: "Body of the first section." },
];

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function until(label: string, check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}

function parseSse(body: string): Ev[] {
  return body.split("\n\n").flatMap(frame => {
    const event = /^event: (.+)$/m.exec(frame);
    const data = /^data: (.+)$/m.exec(frame);
    return event && data ? [{ event: event[1]!, data: JSON.parse(data[1]!) as Record<string, unknown> }] : [];
  });
}

const lastUser = (b: ChatRequestBody) => String([...b.messages].reverse().find(m => m.role === "user")?.content ?? "");
const toolMessages = (b: ChatRequestBody) => b.messages.filter(m => m.role === "tool").map(m => String(m.content));

async function scene(
  o: { keepAliveMs?: number | "default"; executorHook?: (name: string) => void | Promise<void>; beforeTake?: () => Promise<void>; reloginReverifyDelayMs?: number; modelId?: string; enabled?: boolean; checked?: boolean } = {},
) {
  const logs: Array<Record<string, unknown>> = [];
  const rawLogs: string[] = [];
  const stream = {
    write(chunk: string) {
      rawLogs.push(chunk);
      for (const line of chunk.split("\n")) if (line.trim() !== "") logs.push(JSON.parse(line) as Record<string, unknown>);
    },
  };
  const app: { siteLimits?: SiteLimits } = {};
  // Built here, reading the app's own site limits, so the test can spy on them; the app passes them to MCP, REST and chat alike.
  const aiChat = new FixedWindowLimiter({ limit: () => app.siteLimits!.get("rateAiChat"), windowMs: 600_000 });
  const contentRead = new FixedWindowLimiter({ limit: () => app.siteLimits!.get("rateContentRead"), windowMs: 60_000 });
  const ai = new FixedWindowLimiter({ limit: 1_000, windowMs: 60_000 });
  const charges = vi.spyOn(aiChat, "consume");
  const reads = vi.spyOn(contentRead, "consume");
  const quickAi = vi.spyOn(ai, "consume");
  const runtime = createAiRuntime();
  const ka: Array<"write" | "stop"> = [];
  const ctx = await buildCollabTestApp({
    logger: { level: "info", stream },
    limiters: { aiChat, contentRead, ai } as Partial<Limiters>,
    ai: runtime,
    ...(o.keepAliveMs === "default" ? {} : { chatKeepAliveMs: o.keepAliveMs ?? 100 }),
    chatKeepAliveTestHook: e => ka.push(e),
    chatExecutorTestHook: o.executorHook,
    chatBeforeTakeTestHook: o.beforeTake,
    ...(o.reloginReverifyDelayMs === undefined ? {} : { reloginReverifyDelayMs: o.reloginReverifyDelayMs }),
  });
  app.siteLimits = ctx.siteLimits;

  let model: Model = (_b, res) => writeSse(res, textReply("ok"));
  let base = 0;
  const up = await startFakeUpstream((b, res, n) => model(b, res, n - base));
  const setModel = (m: Model) => {
    base = up.requests.length;
    model = m;
  };
  const requests = () => up.requests.slice(base);
  /** From now on a question with "hang" in it streams one chunk and waits for `finish`, one with "fail" gets a 500, and the rest answer at once. */
  const holding = () => {
    const held = new Map<string, http.ServerResponse>();
    setModel((b, res) => {
      const q = lastUser(b);
      if (q.includes("hang")) {
        writeSse(res, [c({ content: "partial " })], { done: false, keepOpen: true });
        held.set(q, res);
      } else if (q.includes("fail")) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
      } else writeSse(res, textReply("fine"));
    });
    return {
      isHeld: (question: string) => held.has(question),
      finish: (question: string, text: string) => {
        const res = held.get(question)!;
        held.delete(question);
        res.write(`data: ${JSON.stringify(c({ content: text }))}\n\ndata: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
        res.end();
      },
    };
  };
  const raws = () => up.raw.slice(base);

  const modelId = o.modelId ?? "model-a";
  const [provider] = await ctx.db.insert(aiProviders).values({ name: "Test Provider", type: "openai_compatible", baseUrl: up.baseUrl, apiKeyEncrypted: null, enabled: true }).returning();
  const [modelRow] = await ctx.db
    .insert(aiModels)
    .values({ providerId: provider!.id, modelId, displayName: "Model A", purpose: "chat", isDefault: true, enabled: true })
    .returning();
  const markChecked = () =>
    ctx.db.update(aiModels).set({ toolCheck: "supported", toolCheckAt: new Date(), toolCheckFingerprint: toolCheckFingerprint(provider!, { modelId }) }).where(eq(aiModels.id, modelRow!.id));
  if (o.checked !== false) await markChecked();
  const setEnabled = (on: boolean) => ctx.db.update(siteSettings).set({ aiChatEnabled: on });
  if (o.enabled !== false) await setEnabled(true);
  const setKey = async (apiKeyEncrypted: (typeof aiProviders.$inferSelect)["apiKeyEncrypted"]) => {
    // Read back: jsonb stores the ciphertext's keys in its own order, and the fingerprint is taken over the stored form.
    const [stored] = await ctx.db.update(aiProviders).set({ apiKeyEncrypted }).where(eq(aiProviders.id, provider!.id)).returning();
    await ctx.db
      .update(aiModels)
      .set({ toolCheck: "supported", toolCheckAt: new Date(), toolCheckFingerprint: toolCheckFingerprint(stored!, { modelId }) })
      .where(eq(aiModels.id, modelRow!.id));
  };

  const admin = await seedUser(ctx.db, { isAdmin: true });
  const asker = await seedUser(ctx.db);
  const conversation = async (u: SeededUser = asker) => (await ctx.db.insert(aiConversations).values({ userId: u.id }).returning({ id: aiConversations.id }))[0]!.id;
  const ask = async (conversationId: string, question: string, u: SeededUser = asker) => {
    const res = await ctx.app.inject({ method: "POST", url: "/api/ai/chat/questions", cookies: await cookieOf(u.id), payload: { conversation_id: conversationId, question } });
    return { res, events: res.statusCode === 200 ? parseSse(res.body) : [] };
  };
  /** Over a real socket, so the test can close the connection. */
  const open = async (conversationId: string, question: string, u: SeededUser = asker) => {
    const ac = new AbortController();
    const cookie = Object.entries(await cookieOf(u.id)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const res = await fetch(`${ctx.baseUrl}/api/ai/chat/questions`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ conversation_id: conversationId, question }),
      signal: ac.signal,
    });
    let body = "";
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) body += decoder.decode(chunk, { stream: true });
      } catch {
        /* closed by the test */
      }
    })();
    return { status: res.status, body: () => body, close: () => ac.abort() };
  };
  const messages = (conversationId: string) => ctx.db.select().from(aiMessages).where(eq(aiMessages.conversationId, conversationId)).orderBy(asc(aiMessages.seq));
  /** The answer stored for this question, which `end` must name. */
  const saved = async (conversationId: string, events: Ev[]) => {
    const conv = events.find(e => e.event === "conversation")!.data;
    const end = events.at(-1)!;
    expect(end.event).toBe("end");
    const rows = await messages(conversationId);
    const i = rows.findIndex(r => r.id === conv.userMessageId);
    expect(rows[i]?.role).toBe("user");
    const answer = rows[i + 1];
    expect(answer?.role).toBe("assistant");
    expect(end.data.messageId).toBe(answer!.id);
    return { user: rows[i]!, answer: answer!, end: end.data as unknown as ChatEndEvent };
  };
  const storedAnswer = async (conversationId: string) => {
    await until("the stored answer", async () => (await messages(conversationId)).some(r => r.role === "assistant"));
    return (await messages(conversationId)).find(r => r.role === "assistant")!;
  };
  /** Same person again, waiting out the moment between the end and the slot being freed. */
  const askAgain = async (conversationId: string, question: string, u: SeededUser = asker) => {
    let last = await ask(conversationId, question, u);
    const deadline = Date.now() + 3_000;
    while (last.res.statusCode === 409 && Date.now() < deadline) {
      await sleep(50);
      last = await ask(conversationId, question, u);
    }
    return last;
  };
  const kaMark = () => ka.length;
  /** Exactly one stop for the question, and no keep-alive line after it. */
  const expectKeepAliveCleared = async (mark: number) => {
    await sleep(500);
    const seen = ka.slice(mark);
    expect(seen.filter(e => e === "stop")).toHaveLength(1);
    expect(seen.slice(seen.indexOf("stop") + 1)).toEqual([]);
  };
  const chargesFor = (userId: string) => charges.mock.calls.filter(call => call[0] === userId).length;
  const readsFor = (userId: string) => reads.mock.calls.filter(call => call[0] === userId).length;
  const logText = () => rawLogs.join("");
  const questionLines = () => logs.filter(l => l.msg === "AI chat question");

  return {
    ctx, up, setModel, holding, requests, raws, provider: provider!, modelRow: modelRow!, admin, asker, conversation, ask, open, messages, saved, storedAnswer, askAgain,
    kaMark, expectKeepAliveCleared, ka, aiChat, chargesFor, readsFor, quickAi, runtime, setKey, setEnabled, markChecked, logs, logText, questionLines,
  };
}

describe("gating", () => {
  it("off by default, only with a checked model, only for a valid question in the person's own conversation", async () => {
    const s = await scene({ enabled: false, checked: false });
    const conv = await s.conversation();
    const status = async () => (await s.ctx.app.inject({ method: "GET", url: "/api/ai/chat/status", cookies: await cookieOf(s.asker.id) })).json();

    expect(await status()).toEqual({ enabled: false, available: false, reason: "not_checked", questionMaxChars: 4_000, answeringMax: 3, writing: WRITING, edits: true });
    let r = await s.ask(conv, "hello");
    expect(r.res.statusCode).toBe(404);
    expect(r.res.json().error.code).toBe("not_found");

    await s.setEnabled(true);
    r = await s.ask(conv, "hello");
    expect(r.res.statusCode).toBe(503);
    expect(r.res.json().error).toMatchObject({ code: "ai_chat_unavailable", reason: "not_checked" });
    expect(await status()).toEqual({ enabled: true, available: false, reason: "not_checked", questionMaxChars: 4_000, answeringMax: 3, writing: WRITING, edits: true, hasConversations: true });

    await s.markChecked();
    expect(await status()).toEqual({ enabled: true, available: true, questionMaxChars: 4_000, answeringMax: 3, writing: WRITING, edits: true });

    for (const question of ["   ", "x".repeat(4_001), "a\u0000b", "a\ud800b"]) {
      r = await s.ask(conv, question);
      expect(r.res.statusCode, JSON.stringify(question.slice(0, 8))).toBe(400);
      expect(r.res.json().error.code).toBe("invalid_body");
    }
    const extra = await s.ctx.app.inject({ method: "POST", url: "/api/ai/chat/questions", cookies: await cookieOf(s.asker.id), payload: { conversation_id: conv, question: "hi", noteId: conv } });
    expect(extra.statusCode).toBe(400);
    const anon = await s.ctx.app.inject({ method: "POST", url: "/api/ai/chat/questions", payload: { conversation_id: conv, question: "hi" } });
    expect(anon.statusCode).toBe(401);

    const bob = await seedUser(s.ctx.db);
    const missing = await s.ask(randomUUID(), "hello");
    r = await s.ask(await s.conversation(bob), "hello");
    expect(r.res.statusCode).toBe(404);
    expect(r.res.body).toBe(missing.res.body);
    expect(s.up.requests).toHaveLength(0);
    expect(await s.messages(conv)).toEqual([]);
  });

  it("an API token is not a session: both routes answer 401 and nothing runs", async () => {
    const s = await scene();
    const conv = await s.conversation();
    const { token } = await seedTokenForUser(s.ctx.db, s.asker.id, "notes:read");
    const headers = { authorization: `Bearer ${token}` };
    const post = await s.ctx.app.inject({ method: "POST", url: "/api/ai/chat/questions", headers, payload: { conversation_id: conv, question: "hi" } });
    expect(post.statusCode).toBe(401);
    const status = await s.ctx.app.inject({ method: "GET", url: "/api/ai/chat/status", headers });
    expect(status.statusCode).toBe(401);
    expect(s.up.requests).toHaveLength(0);
    expect(await s.messages(conv)).toEqual([]);
  });

  it("a conversation takes a question only while both the question and its answer still fit", async () => {
    const s = await scene();
    await s.ctx.siteLimits.update(s.admin.id, { aiChatMessagesPerConversation: 20 });
    const fill = async (n: number) => {
      const conv = await s.conversation();
      await s.ctx.db.insert(aiMessages).values(Array.from({ length: n }, (_, i) => ({ conversationId: conv, seq: i + 1, role: i % 2 === 0 ? "user" : "assistant", text: "m", status: "complete" })));
      return conv;
    };
    const full = await fill(19);
    const r = await s.ask(full, "one more");
    expect(r.res.statusCode).toBe(409);
    expect(r.res.json().error.code).toBe("conversation_full");
    const roomy = await fill(18);
    expect((await s.ask(roomy, "last one")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(await s.messages(roomy)).toHaveLength(20);
  });

  it("status reports answeringMax and follows a saved change", async () => {
    const s = await scene();
    const status = async () => (await s.ctx.app.inject({ method: "GET", url: "/api/ai/chat/status", cookies: await cookieOf(s.asker.id) })).json();
    expect(await status()).toEqual({ enabled: true, available: true, questionMaxChars: 4_000, answeringMax: 3, writing: WRITING, edits: true });
    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 1 });
    expect((await status()).answeringMax).toBe(1);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 5 });
    expect((await status()).answeringMax).toBe(5);
    await s.setEnabled(false);
    expect(await status()).toEqual({ enabled: false, available: true, questionMaxChars: 4_000, answeringMax: 5, writing: WRITING, edits: true });
  });

  it("without collab and editing, status says reading_unavailable and the question route doesn't exist", async () => {
    const t = await buildTestApp();
    const u = await seedUser(t.db);
    const res = await t.app.inject({ method: "GET", url: "/api/ai/chat/status", cookies: await cookieOf(u.id) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: false, available: false, reason: "reading_unavailable", questionMaxChars: 4_000, answeringMax: 3, writing: WRITING, edits: true });
    const post = await t.app.inject({ method: "POST", url: "/api/ai/chat/questions", cookies: await cookieOf(u.id), payload: { conversation_id: randomUUID(), question: "hi" } });
    expect(post.statusCode).toBe(404);
  });

  it("while chat is on and can't answer, status says whether the person has a conversation of their own, as their list would show it", async () => {
    const s = await scene({ checked: false });
    const status = async (u: SeededUser) => (await s.ctx.app.inject({ method: "GET", url: "/api/ai/chat/status", cookies: await cookieOf(u.id) })).json() as { hasConversations?: boolean };
    const listed = async (u: SeededUser) => ((await s.ctx.app.inject({ method: "GET", url: "/api/ai/chat/conversations", cookies: await cookieOf(u.id) })).json() as { conversations: unknown[] }).conversations.length > 0;
    const bob = await seedUser(s.ctx.db);
    expect(await status(s.asker)).toMatchObject({ available: false, hasConversations: false });
    const conv = await s.conversation();
    expect(await status(s.asker)).toMatchObject({ hasConversations: true });
    expect(await status(bob)).toMatchObject({ hasConversations: false });

    // Past its retention, but not purged yet: still in the list, so it still counts.
    await s.ctx.db.update(aiConversations).set({ updatedAt: new Date("2020-01-01T00:00:00Z") }).where(eq(aiConversations.id, conv));
    expect(await listed(s.asker)).toBe(true);
    expect(await status(s.asker)).toMatchObject({ hasConversations: true });
    await s.ctx.db.delete(aiConversations).where(eq(aiConversations.id, conv));
    expect(await status(s.asker)).toMatchObject({ hasConversations: false });

    await s.setEnabled(false);
    expect(await status(s.asker)).not.toHaveProperty("hasConversations");
    await s.setEnabled(true);
    await s.markChecked();
    expect(await status(s.asker)).toMatchObject({ available: true });
    expect(await status(s.asker)).not.toHaveProperty("hasConversations");
  });

  it("without collab and editing, a site with chat on still says whether the person has a conversation", async () => {
    const t = await buildTestApp();
    await t.db.update(siteSettings).set({ aiChatEnabled: true });
    const alice = await seedUser(t.db);
    const bob = await seedUser(t.db);
    await t.db.insert(aiConversations).values({ userId: alice.id });
    const status = async (u: SeededUser) => (await t.app.inject({ method: "GET", url: "/api/ai/chat/status", cookies: await cookieOf(u.id) })).json() as unknown;
    expect(await status(alice)).toMatchObject({ enabled: true, reason: "reading_unavailable", hasConversations: true });
    expect(await status(bob)).toMatchObject({ enabled: true, reason: "reading_unavailable", hasConversations: false });
  });
});

describe("a question", () => {
  it("streams conversation, deltas and end, and stores the question and the answer as text", async () => {
    const s = await scene();
    s.setModel((_b, res) => writeSse(res, [c({ content: "<img src=x " }), c({ content: "onerror=1> **b** \u0000z" }), c({}, "stop")]));
    const conv = await s.conversation();
    await s.ctx.db.update(aiConversations).set({ updatedAt: new Date("2020-01-01T00:00:00Z") }).where(eq(aiConversations.id, conv));
    const mark = s.kaMark();
    const { res, events } = await s.ask(conv, "  What is in my notes?  ");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream");
    expect(res.headers["x-accel-buffering"]).toBe("no");
    expect(events[0]!.event).toBe("conversation");
    expect(events[1]).toEqual({ event: "activity", data: { state: "waiting" } });
    const middle = events.slice(1, -1).filter(e => e.event !== "activity");
    expect(middle.every(e => e.event === "delta")).toBe(true);
    expect(middle.map(e => e.data.text).join("")).toBe("<img src=x onerror=1> **b** \u0000z");
    const { user, answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "complete", usage: expect.any(Object) });
    expect(events[0]!.data).toEqual({ id: conv, title: "What is in my notes?", userMessageId: user.id });
    expect(user).toMatchObject({ text: "What is in my notes?", status: "complete", code: null });
    expect(answer).toMatchObject({ text: "<img src=x onerror=1> **b** z", status: "complete", code: null, sourceNoteIds: [] });
    expect(Object.keys(s.requests()[0]!)).toEqual(["model", "stream", "messages", "tools"]);
    const [row] = await s.ctx.db.select({ title: aiConversations.title, updatedAt: aiConversations.updatedAt }).from(aiConversations).where(eq(aiConversations.id, conv));
    expect(row!.title).toBe("What is in my notes?");
    expect(row!.updatedAt.getTime()).toBeGreaterThan(Date.parse("2020-01-01T00:00:00Z"));
    const read = (await s.ctx.app.inject({ method: "GET", url: `/api/ai/chat/conversations/${conv}`, cookies: await cookieOf(s.asker.id) })).json() as ChatConversationDto;
    expect(read).toEqual({
      id: conv,
      title: "What is in my notes?",
      referencesOnly: false,
      writeMode: "ask",
      usage: expect.any(Object),
      messages: [
        { id: user.id, role: "user", text: "What is in my notes?", status: "complete", createdAt: user.createdAt.toISOString(), sources: [], unavailableSources: 0 },
        { id: answer.id, role: "assistant", text: "<img src=x onerror=1> **b** z", status: "complete", createdAt: answer.createdAt.toISOString(), sources: [], unavailableSources: 0 },
      ],
    });
    await s.expectKeepAliveCleared(mark);
  });

  it("never runs a tool outside the list: create_note is refused as unknown_tool and no note is made", async () => {
    const s = await scene();
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("create_note", { title: "made by the model" }) : textReply("done")));
    const before = (await s.ctx.db.select({ n: count() }).from(notes))[0]!.n;
    const { events } = await s.ask(await s.conversation(), "make a note");
    expect(events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await s.ctx.db.select({ n: count() }).from(notes))[0]!.n).toBe(before);
    expect(toolMessages(s.requests()[1]!)).toEqual([refusalContent("unknown_tool", unknownToolMessage("create_note"))]);
  });
});

describe("several conversations at once", () => {
  it("questions in two conversations run at once and each stores its question and answer in order", async () => {
    const s = await scene();
    const h = s.holding();
    const [conv1, conv2] = [await s.conversation(), await s.conversation()];
    const first = s.ask(conv1, "hang one");
    const second = s.ask(conv2, "hang two");
    await until("both questions upstream", () => h.isHeld("hang one") && h.isHeld("hang two"));
    h.finish("hang two", "second answer");
    h.finish("hang one", "first answer");
    for (const [conv, pending, question, text] of [
      [conv1, first, "hang one", "partial first answer"],
      [conv2, second, "hang two", "partial second answer"],
    ] as const) {
      const { user, answer, end } = await s.saved(conv, (await pending).events);
      expect(end.status).toBe("complete");
      expect([user.seq, user.text, answer.seq, answer.text]).toEqual([1, question, 2, text]);
    }
    expect(s.requests()).toHaveLength(2);
  });

  it("the same conversation asked twice at once: one is answered, the other is chat_busy and stores nothing", async () => {
    const s = await scene();
    const h = s.holding();
    const conv = await s.conversation();
    const both = [s.ask(conv, "hang a"), s.ask(conv, "hang b")];
    const refused = await Promise.race(both);
    expect(refused.res.statusCode).toBe(409);
    expect(refused.res.json().error).toEqual({ code: "chat_busy", message: "This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped." });
    await until("the other question upstream", () => h.isHeld("hang a") || h.isHeld("hang b"));
    const asked = h.isHeld("hang a") ? "hang a" : "hang b";
    h.finish(asked, "answered");
    const results = await Promise.all(both);
    expect(results.map(r => r.res.statusCode).sort()).toEqual([200, 409]);
    expect((await s.messages(conv)).map(m => [m.seq, m.role, m.text])).toEqual([
      [1, "user", asked],
      [2, "assistant", "partial answered"],
    ]);
    expect(s.requests()).toHaveLength(1);
  });

  it("at the limit a question in another conversation is chat_answering_limit and lists the conversations being answered; at 1 any second question is refused; a lowered limit stops nothing; a raised one applies to the next question", async () => {
    const s = await scene();
    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 2 });
    const h = s.holding();
    const [conv1, conv2, conv3] = [await s.conversation(), await s.conversation(), await s.conversation()];
    const first = s.ask(conv1, "hang one");
    await until("the first question upstream", () => h.isHeld("hang one"));
    const second = s.ask(conv2, "hang two");
    await until("the second question upstream", () => h.isHeld("hang two"));
    const limitBody = (answering: Array<{ id: string; title: string | null }>) => ({
      error: { code: "chat_answering_limit", message: "You already have the most conversations being answered at once. Wait for one to finish, or stop one.", answering },
    });

    let r = await s.ask(conv3, "a third");
    expect(r.res.statusCode).toBe(409);
    expect(r.res.json()).toEqual(limitBody([{ id: conv1, title: "hang one" }, { id: conv2, title: "hang two" }]));
    const bob = await seedUser(s.ctx.db);
    expect((await s.ask(await s.conversation(bob), "mine", bob)).events.at(-1)!.data).toMatchObject({ status: "complete" });

    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 1 });
    h.finish("hang two", "still answered");
    const { answer } = await s.saved(conv2, (await second).events);
    expect(answer).toMatchObject({ status: "complete", text: "partial still answered" });
    r = await s.ask(conv3, "a third again");
    expect(r.res.statusCode).toBe(409);
    expect(r.res.json()).toEqual(limitBody([{ id: conv1, title: "hang one" }]));
    r = await s.ask(conv1, "the same one");
    expect(r.res.json().error.code).toBe("chat_busy");
    expect(await s.messages(conv3)).toEqual([]);

    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 3 });
    expect((await s.ask(conv3, "now there is room")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    h.finish("hang one", "first answer");
    expect((await first).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect((await s.messages(conv1)).map(m => m.text)).toEqual(["hang one", "partial first answer"]);
  });

  it("the slot of a conversation frees however its question ends", async () => {
    const s = await scene();
    await s.ctx.siteLimits.update(s.admin.id, { aiChatAnsweringPerUser: 2, aiChatMessagesPerConversation: 20 });
    const h = s.holding();
    const steady = await s.conversation();
    const throughout = s.ask(steady, "hang steady");
    await until("the steady question upstream", () => h.isHeld("hang steady"));
    /** The conversation takes a new question, and with the steady one still answering a third conversation can start too. */
    const freed = async (conv: string | null) => {
      if (conv !== null) expect((await s.askAgain(conv, "once more")).events.at(-1)!.data).toMatchObject({ status: "complete" });
      expect((await s.askAgain(await s.conversation(), "beside it")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    };

    const completed = await s.conversation();
    expect((await s.ask(completed, "plain")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    await freed(completed);

    const failed = await s.conversation();
    expect((await s.ask(failed, "fail now")).events.at(-1)!.data).toMatchObject({ status: "error", code: "upstream_error" });
    await freed(failed);

    const closed = await s.conversation();
    const gone = await s.open(closed, "hang closed");
    await until("the closed question upstream", () => h.isHeld("hang closed"));
    gone.close();
    expect(await s.storedAnswer(closed)).toMatchObject({ status: "stopped", code: "aborted" });
    await freed(closed);

    const doomed = await s.conversation();
    const pending = s.ask(doomed, "hang doomed");
    await until("the doomed question upstream", () => h.isHeld("hang doomed"));
    await s.ctx.db.delete(aiConversations).where(eq(aiConversations.id, doomed));
    const SECRET_ANSWER = `secret-answer-${randomUUID()}`;
    h.finish("hang doomed", SECRET_ANSWER);
    expect((await pending).events.at(-1)).toEqual({ event: "end", data: { messageId: null, status: "error", code: "save_failed" } });
    expect(s.logText()).not.toContain(SECRET_ANSWER);
    expect(s.questionLines().some(l => l.end === "save_failed")).toBe(true);
    await freed(null);

    const limited = await s.conversation();
    await s.ctx.siteLimits.update(s.admin.id, { rateAiChat: 32 });
    while (s.aiChat.consume(s.asker.id)) { /* use up the window */ }
    let r = await s.ask(limited, "too soon");
    expect(r.res.statusCode).toBe(429);
    await s.ctx.siteLimits.update(s.admin.id, { rateAiChat: 600 });
    await freed(limited);

    const full = await s.conversation();
    await s.ctx.db.insert(aiMessages).values(Array.from({ length: 19 }, (_, i) => ({ conversationId: full, seq: i + 1, role: i % 2 === 0 ? "user" : "assistant", text: "m", status: "complete" })));
    for (const question of ["one more", "and another"]) {
      r = await s.ask(full, question);
      expect(r.res.statusCode).toBe(409);
      expect(r.res.json().error.code).toBe("conversation_full");
    }
    await freed(null);
    expect(await s.messages(full)).toHaveLength(19);

    h.finish("hang steady", "steady answer");
    expect((await throughout).events.at(-1)!.data).toMatchObject({ status: "complete" });
  });

  it("a conversation that its own answer fills refuses the next question even when it arrives during that answer", async () => {
    let holdNextTake = false;
    let entered = false;
    let letGo!: () => void;
    const gate = new Promise<void>(r => (letGo = r));
    const s = await scene({
      beforeTake: async () => {
        if (!holdNextTake) return;
        holdNextTake = false;
        entered = true;
        await gate;
      },
    });
    await s.ctx.siteLimits.update(s.admin.id, { aiChatMessagesPerConversation: 20 });
    const h = s.holding();
    const conv = await s.conversation();
    await s.ctx.db.insert(aiMessages).values(Array.from({ length: 17 }, (_, i) => ({ conversationId: conv, seq: i + 1, role: i % 2 === 0 ? "user" : "assistant", text: "m", status: "complete" })));
    const first = s.ask(conv, "hang last fitting");
    await until("the first question upstream", () => h.isHeld("hang last fitting"));
    holdNextTake = true;
    const late = s.ask(conv, "one too many");
    await until("the second question after its lookup", () => entered);
    h.finish("hang last fitting", "fills it");
    expect((await first).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(await s.messages(conv)).toHaveLength(19);
    letGo();
    const r = await late;
    expect(r.res.statusCode).toBe(409);
    expect(r.res.json().error.code).toBe("conversation_full");
    expect(await s.messages(conv)).toHaveLength(19);
    expect(s.requests()).toHaveLength(1);
  });

  it("a provider already marked degraded is refused before anything is stored", async () => {
    const s = await scene();
    const conv = await s.conversation();
    s.runtime.degraded.add(s.provider.id);
    const r = await s.ask(conv, "hello");
    expect(r.res.statusCode).toBe(503);
    expect(r.res.json().error.code).toBe("provider_unavailable");
    expect(s.up.requests).toHaveLength(0);
    expect(await s.messages(conv)).toEqual([]);
  });

  it("a key that can't be decrypted is refused before anything is stored, and frees nothing it didn't take", async () => {
    const s = await scene();
    const conv = await s.conversation();
    await s.setKey(encryptApiKey("a-completely-different-secret-".repeat(3), "sk-x", s.provider.id));
    const r = await s.ask(conv, "hello");
    expect(r.res.statusCode).toBe(503);
    expect(r.res.json().error.code).toBe("provider_unavailable");
    expect(s.runtime.degraded.has(s.provider.id)).toBe(true);
    expect(await s.messages(conv)).toEqual([]);
    await s.setKey(null);
    s.runtime.degraded.delete(s.provider.id);
    const again = await s.ask(conv, "hello again");
    expect(again.res.statusCode).toBe(200);
    expect(again.events.at(-1)!.data).toMatchObject({ status: "complete" });
  });

  it("a question at the length limit followed by spaces is stored trimmed", async () => {
    const s = await scene();
    const conv = await s.conversation();
    const { events } = await s.ask(conv, `${"q".repeat(4_000)}${" ".repeat(5_000)}`);
    const { user, end } = await s.saved(conv, events);
    expect(end.status).toBe("complete");
    expect(user.text).toBe("q".repeat(4_000));
  });
});

describe("a closed connection", () => {
  it("during a tool: no later request or read, and the answer is stored empty as aborted", async () => {
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let hookCalls = 0;
    const s = await scene({
      executorHook: async () => {
        hookCalls += 1;
        entered = true;
        await gate;
      },
    });
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Read me", BLOCKS);
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : textReply("never")));
    const conv = await s.conversation();
    const mark = s.kaMark();
    const q = await s.open(conv, "read it");
    await until("the tool to start", () => entered);
    const readsBefore = s.readsFor(s.asker.id);
    q.close();
    await until("the server to see the close", () => s.ka.slice(mark).includes("stop"));
    release();
    const answer = await s.storedAnswer(conv);
    expect(answer).toMatchObject({ text: "", status: "stopped", code: "aborted" });
    await sleep(300);
    expect(s.requests()).toHaveLength(1);
    expect(hookCalls).toBe(1);
    expect(s.readsFor(s.asker.id)).toBe(readsBefore);
    await s.expectKeepAliveCleared(mark);
  });

  it("while streaming: no later request, and the streamed text is stored", async () => {
    let hookCalls = 0;
    const s = await scene({ executorHook: () => void (hookCalls += 1) });
    s.setModel((_b, res) => writeSse(res, [c({ content: "first part " })], { done: false, keepOpen: true }));
    const conv = await s.conversation();
    const mark = s.kaMark();
    const q = await s.open(conv, "stream it");
    await until("the first delta", () => q.body().includes("first part"));
    q.close();
    const answer = await s.storedAnswer(conv);
    expect(answer).toMatchObject({ text: "first part ", status: "stopped", code: "aborted" });
    await sleep(300);
    expect(s.requests()).toHaveLength(1);
    expect(hookCalls).toBe(0);
    await s.expectKeepAliveCleared(mark);
  });
});

describe("a revoked account or session", () => {
  /** A session row of its own, so signing it out leaves the person's other sessions alone. */
  const newSession = async (s: Awaited<ReturnType<typeof scene>>, userId: string) => {
    const [row] = await s.ctx.db.select({ tv: users.tokenVersion }).from(users).where(eq(users.id, userId));
    const sid = await insertSession(s.ctx.db, userId, TEST_SESSION_TTL);
    return { [SESSION_COOKIE]: await signSession(testConfig.appSecret, { userId, tv: row!.tv, sid }, TEST_SESSION_TTL) };
  };
  const askWith = async (s: Awaited<ReturnType<typeof scene>>, cookies: Record<string, string>, conversationId: string, question: string) => {
    const res = await s.ctx.app.inject({ method: "POST", url: "/api/ai/chat/questions", cookies, payload: { conversation_id: conversationId, question } });
    return { res, events: res.statusCode === 200 ? parseSse(res.body) : [] };
  };

  it("disabling the account during a read stops the question as Stop does, and frees the person's slot", async () => {
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let hookCalls = 0;
    const s = await scene({
      executorHook: async () => {
        hookCalls += 1;
        entered = true;
        await gate;
      },
    });
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Read me", BLOCKS);
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : textReply("never")));
    const conv = await s.conversation();
    const mark = s.kaMark();
    const pending = s.ask(conv, "read it");
    await until("the tool to start", () => entered);
    const readsBefore = s.readsFor(s.asker.id);
    const disabled = await s.ctx.app.inject({ method: "POST", url: `/api/admin/users/${s.asker.id}/disable`, cookies: await cookieOf(s.admin.id) });
    expect(disabled.statusCode).toBe(204);
    release();
    const { events } = await pending;
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "stopped", code: "aborted", usage: expect.any(Object) });
    expect(answer).toMatchObject({ text: "", status: "stopped", code: "aborted" });
    expect(s.requests()).toHaveLength(1);
    expect(hookCalls).toBe(1);
    expect(s.readsFor(s.asker.id)).toBe(readsBefore);
    await s.expectKeepAliveCleared(mark);

    expect((await s.ctx.app.inject({ method: "POST", url: `/api/admin/users/${s.asker.id}/enable`, cookies: await cookieOf(s.admin.id) })).statusCode).toBe(204);
    s.setModel((_b, res) => writeSse(res, textReply("fine")));
    const again = await askWith(s, await newSession(s, s.asker.id), conv, "back again");
    expect(again.res.statusCode).toBe(200);
    expect(again.events.at(-1)!.data).toMatchObject({ status: "complete" });
  });

  it("signing out the session that asked stops it and keeps the streamed text; signing out another session doesn't", async () => {
    const s = await scene();
    let held: http.ServerResponse | undefined;
    s.setModel((b, res) => {
      if (lastUser(b).includes("hang")) {
        writeSse(res, [c({ content: "partial " })], { done: false, keepOpen: true });
        held = res;
      } else writeSse(res, textReply("fine"));
    });
    const asking = await newSession(s, s.asker.id);
    const conv = await s.conversation();
    const mark = s.kaMark();
    let settled = false;
    const pending = askWith(s, asking, conv, "hang on").finally(() => (settled = true));
    await until("the question upstream", () => held !== undefined);

    const otherDevice = await s.ctx.app.inject({ method: "POST", url: "/api/auth/logout", cookies: await cookieOf(s.asker.id) });
    expect(otherDevice.statusCode).toBe(204);
    await sleep(300);
    expect(settled).toBe(false);
    expect(held!.writableEnded).toBe(false);

    expect((await s.ctx.app.inject({ method: "POST", url: "/api/auth/logout", cookies: asking })).statusCode).toBe(204);
    const { events } = await pending;
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "stopped", code: "aborted", usage: expect.any(Object) });
    expect(answer).toMatchObject({ text: "partial ", status: "stopped", code: "aborted" });
    expect(s.requests()).toHaveLength(1);
    await s.expectKeepAliveCleared(mark);

    const again = await askWith(s, await newSession(s, s.asker.id), conv, "after signing out");
    expect(again.res.statusCode).toBe(200);
    expect(again.events.at(-1)!.data).toMatchObject({ status: "complete" });
  });

  it("signing out stops every question of that session and not the other session's; disabling the account stops all of them", async () => {
    const s = await scene();
    const h = s.holding();
    const one = await newSession(s, s.asker.id);
    const two = await newSession(s, s.asker.id);
    const [a1, a2, b1] = [await s.conversation(), await s.conversation(), await s.conversation()];
    let otherSettled = false;
    /** Wrapped, so awaiting the call waits only until the question reaches the model. */
    const ask = async (cookies: Record<string, string>, conv: string, question: string) => {
      const pending = askWith(s, cookies, conv, question);
      await until(`${question} upstream`, () => h.isHeld(question));
      return { pending };
    };
    const { pending: pa1 } = await ask(one, a1, "hang a1");
    const { pending: pa2 } = await ask(one, a2, "hang a2");
    const { pending: pb1 } = await ask(two, b1, "hang b1");
    void pb1.finally(() => (otherSettled = true));

    expect((await s.ctx.app.inject({ method: "POST", url: "/api/auth/logout", cookies: one })).statusCode).toBe(204);
    for (const [conv, pending] of [[a1, pa1], [a2, pa2]] as const) {
      const { answer, end } = await s.saved(conv, (await pending).events);
      expect(end).toEqual({ messageId: answer.id, status: "stopped", code: "aborted", usage: expect.any(Object) });
      expect(answer.text).toBe("partial ");
    }
    await sleep(300);
    expect(otherSettled).toBe(false);

    const disabled = await s.ctx.app.inject({ method: "POST", url: `/api/admin/users/${s.asker.id}/disable`, cookies: await cookieOf(s.admin.id) });
    expect(disabled.statusCode).toBe(204);
    const { answer, end } = await s.saved(b1, (await pb1).events);
    expect(end).toEqual({ messageId: answer.id, status: "stopped", code: "aborted", usage: expect.any(Object) });
    expect(s.requests()).toHaveLength(3);

    expect((await s.ctx.app.inject({ method: "POST", url: `/api/admin/users/${s.asker.id}/enable`, cookies: await cookieOf(s.admin.id) })).statusCode).toBe(204);
    const fresh = await newSession(s, s.asker.id);
    for (const conv of [a1, a2, b1]) expect((await askWith(s, fresh, conv, "back again")).events.at(-1)!.data).toMatchObject({ status: "complete" });
  });

  it("signing in again in the same browser stops the replaced session's questions after the delay, and not another session's", async () => {
    const DELAY_MS = 500;
    const s = await scene({ reloginReverifyDelayMs: DELAY_MS });
    const password = "correct-horse-battery-staple";
    await s.ctx.db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, s.asker.id));
    const h = s.holding();
    const replaced = await newSession(s, s.asker.id);
    const other = await newSession(s, s.asker.id);
    const [a1, a2, b1] = [await s.conversation(), await s.conversation(), await s.conversation()];
    const settled = new Set<string>();
    const ask = async (cookies: Record<string, string>, conv: string, question: string) => {
      const pending = askWith(s, cookies, conv, question).finally(() => settled.add(question));
      await until(`${question} upstream`, () => h.isHeld(question));
      return { pending };
    };
    const { pending: pa1 } = await ask(replaced, a1, "hang a1");
    const { pending: pa2 } = await ask(replaced, a2, "hang a2");
    const { pending: pb1 } = await ask(other, b1, "hang b1");

    const login = await s.ctx.app.inject({ method: "POST", url: "/api/auth/login", cookies: replaced, payload: { email: s.asker.email, password } });
    expect(login.statusCode).toBe(200);
    await sleep(DELAY_MS / 2);
    expect([...settled]).toEqual([]);
    for (const [conv, pending] of [[a1, pa1], [a2, pa2]] as const) {
      const { end } = await s.saved(conv, (await pending).events);
      expect(end).toMatchObject({ status: "stopped", code: "aborted" });
    }
    expect(settled.has("hang b1")).toBe(false);
    h.finish("hang b1", "kept");
    const { answer } = await s.saved(b1, (await pb1).events);
    expect(answer).toMatchObject({ status: "complete", text: "partial kept" });
  });
});

describe("the chat rate limit", () => {
  it("429 before the stream, too_many_requests inside it, a raised limit applies at once, and quick AI isn't charged", async () => {
    const s = await scene();
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Two steps", BLOCKS);
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : textReply("two")));
    await s.ctx.siteLimits.update(s.admin.id, { rateAiChat: 32 });

    const spent = await seedUser(s.ctx.db);
    const spentConv = await s.conversation(spent);
    for (let i = 0; i < 32; i += 1) s.aiChat.consume(spent.id);
    const r = await s.ask(spentConv, "no steps left", spent);
    expect(r.res.statusCode).toBe(429);
    expect(r.res.json().error.code).toBe("too_many_requests");
    expect(await s.messages(spentConv)).toEqual([]);

    const conv = await s.conversation();
    for (let i = 0; i < 31; i += 1) s.aiChat.consume(s.asker.id);
    const mark = s.kaMark();
    const { events } = await s.ask(conv, "one step left");
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "error", code: "too_many_requests", usage: expect.any(Object) });
    expect(s.requests()).toHaveLength(1);
    await s.expectKeepAliveCleared(mark);

    await s.ctx.siteLimits.update(s.admin.id, { rateAiChat: 600 });
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : textReply("two")));
    const before = s.chargesFor(s.asker.id);
    const again = await s.ask(conv, "now with room");
    expect(again.events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(s.chargesFor(s.asker.id) - before).toBe(2);
    expect(s.quickAi).not.toHaveBeenCalled();
  });
});

describe("settings", () => {
  it("a change made while a question runs applies from the next question", async () => {
    const s = await scene();
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Steps", BLOCKS);
    const conv = await s.conversation();
    s.setModel((_b, res, step) => {
      if (step === 1) {
        void s.ctx.siteLimits.update(s.admin.id, { aiChatMaxSteps: 2 }).then(() => writeSse(res, callReply("read_note_outline", { note_id: n.id })));
      } else writeSse(res, textReply("answer"));
    });
    expect((await s.ask(conv, "first")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(s.requests()[1]!.tool_choice).toBeUndefined();

    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : textReply("answer")));
    expect((await s.ask(conv, "second")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(s.requests()[1]!.tool_choice).toBe("none");
  });

  it("the list size per call follows aiChatListChars", async () => {
    const s = await scene();
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Many links", BLOCKS);
    const rows = Array.from({ length: 200 }, (_, i) => {
      const head = `https://e.example/${String(i).padStart(3, "0")}?`;
      return { ownerId: s.asker.id, kind: "link", url: head + "x".repeat(2_000 - head.length), title: "t" };
    });
    const items = await s.ctx.db.insert(spaceItems).values(rows).returning({ id: spaceItems.id });
    await s.ctx.db.insert(noteReferences).values(items.map(item => ({ noteId: n.id, targetItemId: item.id })));
    await s.ctx.siteLimits.update(s.admin.id, { aiChatListChars: 12_000 });
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("list_note_references", { note_id: n.id }) : textReply("listed")));
    expect((await s.ask(await s.conversation(), "list them")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    const [content] = toolMessages(s.requests()[1]!);
    expect(content!.length).toBeLessThanOrEqual(12_000);
    expect(content!.length).toBeGreaterThan(8_000);
  });

  it("the response size per step follows aiChatResponseBytes", async () => {
    const s = await scene();
    const conv = await s.conversation();
    const big = (_b: ChatRequestBody, res: http.ServerResponse) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 6; i += 1) res.write(`data: ${JSON.stringify(c({ reasoning_content: "r".repeat(1_000_000) }))}\n\n`);
      res.write(`data: ${JSON.stringify(c({ content: "done" }))}\n\ndata: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
      res.end();
    };
    await s.ctx.siteLimits.update(s.admin.id, { aiChatResponseBytes: 5_242_880 });
    s.setModel(big);
    expect((await s.ask(conv, "think a lot")).events.at(-1)!.data).toMatchObject({ status: "error", code: "upstream_error" });
    expect(s.requests()).toHaveLength(1);

    await s.ctx.siteLimits.update(s.admin.id, { aiChatResponseBytes: null });
    s.setModel(big);
    expect((await s.ask(conv, "think a lot again")).events.at(-1)!.data).toMatchObject({ status: "complete" });
  });
});

describe("step 0: the conversation's references", () => {
  it("lists only what the asker can read, in the user message, and later questions don't carry the list", async () => {
    const s = await scene();
    const bob = await seedUser(s.ctx.db);
    const tag = randomUUID().slice(0, 8);
    const readable = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, `Readable-${tag}`, BLOCKS);
    const hidden = await seedIndexedNote(s.ctx.db, { ownerId: bob.id }, `Private-${tag}`, BLOCKS);
    const trashed = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, `Trashed-${tag}`, BLOCKS);
    await s.ctx.db.update(notes).set({ deletedAt: new Date(), deletedBy: s.asker.id }).where(eq(notes.id, trashed.id));
    const conv = await s.conversation();
    const refRows = await s.ctx.db
      .insert(aiConversationReferences)
      .values([readable, hidden, trashed].map(note => ({ conversationId: conv, targetNoteId: note.id })))
      .returning({ id: aiConversationReferences.id });
    s.setModel((_b, res) => writeSse(res, textReply("answer one")));

    const { events } = await s.ask(conv, "first question");
    expect(events.map(e => e.event).slice(0, 2)).toEqual(["conversation", "tool"]);
    expect(events[1]!.data).toEqual({ step: 0, display: { kind: "conversation_references", notes: 1, files: 0, links: 0, inaccessible: 2, more: false } });
    const first = s.requests()[0]!;
    const system = String(first.messages[0]!.content);
    expect(system).not.toContain(REFERENCES_INTRO);
    expect(system).not.toContain(`Readable-${tag}`);
    const user = lastUser(first);
    expect(user.startsWith(REFERENCES_INTRO)).toBe(true);
    const lines = user.split("\n");
    const listed = JSON.parse(lines[1]!) as Array<Record<string, unknown>>;
    expect(listed).toEqual([{ kind: "note", accessible: true, noteId: readable.id, title: `Readable-${tag}` }]);
    expect(lines.slice(2)).toEqual(["2 more references you can't access right now.", QUESTION_LINE, "first question"]);
    for (const secret of [`Private-${tag}`, `Trashed-${tag}`, hidden.id, trashed.id, refRows[1]!.id, refRows[2]!.id]) expect(JSON.stringify(first)).not.toContain(secret);
    const shown = (await s.ctx.app.inject({ method: "GET", url: `/api/ai/chat/conversations/${conv}/references`, cookies: await cookieOf(s.asker.id) })).json() as { references: NoteReferenceDto[] };
    // Inserted in one statement, so they share added_at and order by id: compare by id.
    const byId = new Map(shown.references.map(r => [r.id, r]));
    expect([...byId.keys()].sort()).toEqual(refRows.map(r => r.id).sort());
    expect(byId.get(refRows[0]!.id)).toMatchObject({ kind: "note", accessible: true, noteId: readable.id, title: `Readable-${tag}` });
    expect(byId.get(refRows[1]!.id)).toEqual({ id: refRows[1]!.id, kind: "note", accessible: false });
    expect(byId.get(refRows[2]!.id)).toEqual({ id: refRows[2]!.id, kind: "note", accessible: false });

    await s.ask(conv, "second question");
    const [titled] = await s.ctx.db.select({ title: aiConversations.title }).from(aiConversations).where(eq(aiConversations.id, conv));
    expect(titled!.title).toBe("first question");
    const second = s.requests()[1]!;
    expect(second.messages.slice(0, -1).map(m => String(m.content)).some(t => t.includes(REFERENCES_INTRO))).toBe(false);
    expect(second.messages.slice(1, 3)).toEqual([{ role: "user", content: "first question" }, { role: "assistant", content: "answer one" }]);
  });
});

describe("files and links in the conversation's references", () => {
  type Chat = Awaited<ReturnType<typeof chatApp>>;
  const addItems = async (s: Chat, u: SeededUser, conv: string, targets: unknown[]) => {
    const res = await s.call(u, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as { references: NoteReferenceDto[] }).references;
  };

  it("step 0 lists the note, the file and the link for the model and counts each kind", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Mine" });
    const file = await insertLibraryFile(s.ctx.db, { ownerId: alice.id }, { fileName: "report.pdf" });
    const [link] = await s.ctx.db.insert(spaceItems).values({ ownerId: alice.id, kind: "link", url: "https://example.com/page", title: "Example page" }).returning({ id: spaceItems.id });
    const conv = await s.create(alice);
    await addItems(s, alice, conv, [{ kind: "item", itemId: link!.id }, { kind: "item", itemId: file }, { kind: "note", noteId: mine.id }]);
    const from = s.up.requests.length;
    const { events } = await s.ask(alice, conv, "what is here?");
    expect(events[1]).toEqual({ event: "tool", data: { step: 0, display: { kind: "conversation_references", notes: 1, files: 1, links: 1, inaccessible: 0, more: false } } });
    const user = lastUser(s.up.requests[from]!).split("\n");
    expect(user[0]).toBe(REFERENCES_INTRO);
    expect(JSON.parse(user[1]!)).toEqual([
      { kind: "note", accessible: true, noteId: mine.id, title: "Mine" },
      { kind: "file", accessible: true, itemId: file, fileName: "report.pdf", mime: PDF, size: 1234 },
      { kind: "link", accessible: true, itemId: link!.id, url: "https://example.com/page", title: "Example page" },
    ]);
  });

  it("a question reads a file of the conversation's references with only space_item_id; the answer lists no source", async () => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    const file = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, [{ number: 1, text: "personal page" }], { fileName: "mine.pdf" });
    const conv = await s.create(alice);
    await addItems(s, alice, conv, [{ kind: "item", itemId: file }]);
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_attachment", { space_item_id: file }) : textReply("read it")));
    const from = s.up.requests.length;
    const { events } = await s.ask(alice, conv, "what does my file say?");
    expect(events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(events.find(e => e.event === "tool" && e.data.step === 1)!.data.display).toEqual({ kind: "reference_file", noteId: null, title: null, fileName: "mine.pdf", readable: true });
    const [content] = toolMessages(s.up.requests[from + 1]!);
    expect(JSON.parse(content!)).toMatchObject({ attachment: { spaceItemId: file, name: "mine.pdf" }, part: { text: "personal page" } });
    const answer = ((await s.call(alice, "GET", `/api/ai/chat/conversations/${conv}`)).json() as ChatConversationDto).messages.at(-1)!;
    expect(answer).toMatchObject({ role: "assistant", text: "read it", sources: [], unavailableSources: 0 });
  });

  it("a file of the asker's library that isn't in the conversation is read, unless the conversation is limited to its references", async () => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    const file = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, [{ number: 1, text: "personal page" }], { fileName: "mine.pdf" });
    const conv = await s.create(alice);
    const listed = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, [{ number: 1, text: "listed page" }], { fileName: "listed.pdf" });
    await addItems(s, alice, conv, [{ kind: "item", itemId: listed }]);
    const reply = async () => {
      s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_attachment", { space_item_id: file }) : textReply("done")));
      const from = s.up.requests.length;
      expect((await s.ask(alice, conv, "what does my file say?")).events.at(-1)!.data).toMatchObject({ status: "complete" });
      return JSON.parse(toolMessages(s.up.requests[from + 1]!)[0]!) as object;
    };
    expect(await reply()).toMatchObject({ attachment: { spaceItemId: file, name: "mine.pdf" }, part: { text: "personal page" } });
    expect((await s.call(alice, "PATCH", `/api/ai/chat/conversations/${conv}`, { references_only: true })).statusCode).toBe(200);
    expect(await reply()).toMatchObject({ code: "out_of_scope" });
  });
});

describe("an empty step", () => {
  it("is sent again once, then the closing step, and ends empty_answer without being sent back later", async () => {
    const s = await scene();
    s.setModel((_b, res) => writeSse(res, emptyReply()));
    const conv = await s.conversation();
    const before = s.chargesFor(s.asker.id);
    const { events } = await s.ask(conv, "say something");
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "error", code: "empty_answer", usage: expect.any(Object) });
    expect(answer).toMatchObject({ text: "", status: "error", code: "empty_answer" });
    expect(s.requests()).toHaveLength(3);
    expect(s.raws()[1]).toBe(s.raws()[0]);
    expect(s.requests()[2]!.tool_choice).toBe("none");
    expect(s.requests()[2]!.messages.at(-1)).toEqual({ role: "user", content: CLOSING_MESSAGE });
    expect(s.chargesFor(s.asker.id) - before).toBe(3);

    s.setModel((_b, res) => writeSse(res, textReply("ok")));
    await s.ask(conv, "again");
    expect(s.requests()[0]!.messages.slice(1).map(m => m.role)).toEqual(["user", "user"]);
  });
});

describe("the log", () => {
  it("one line per question with counts and the model row id, and no content", async () => {
    const MODEL_NAME = `unique-model-name-${randomUUID()}`;
    const s = await scene({ modelId: MODEL_NAME });
    const tag = randomUUID().slice(0, 8);
    const QUESTION = `question-${tag}`;
    const ANSWER = `answer-${tag}`;
    const WORD = `zebrafinch${tag}`;
    const BODY = `bodytext${tag}`;
    const TITLE = `LogTitle-${tag}`;
    const UPSTREAM = `upstream-secret-${tag}`;
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, TITLE, [{ id: "p0", text: `${WORD} ${BODY}` }]);
    const conv = await s.conversation();
    await s.ctx.db.insert(aiConversationReferences).values({ conversationId: conv, targetNoteId: n.id });
    s.setModel((_b, res, step) =>
      writeSse(res, step === 1 ? callReply("search_notes", { query: WORD }) : step === 2 ? callReply("read_note_outline", { note_id: n.id }) : textReply(ANSWER)),
    );
    expect((await s.ask(conv, QUESTION)).events.at(-1)!.data).toMatchObject({ status: "complete" });
    expect(toolMessages(s.requests()[2]!).join("")).toContain(TITLE);
    expect((await s.messages(conv)).filter(m => m.role === "assistant").map(m => m.sourceNoteIds)).toEqual([[n.id]]);

    s.setModel((_b, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: UPSTREAM } }));
    });
    expect((await s.ask(conv, `${QUESTION} again`)).events.at(-1)!.data).toMatchObject({ status: "error", code: "upstream_error" });

    const text = s.logText();
    for (const secret of [QUESTION, ANSWER, WORD, BODY, TITLE, UPSTREAM, MODEL_NAME]) expect(text, secret).not.toContain(secret);
    const [ok, failed] = s.questionLines();
    expect(ok).toMatchObject({ level: 30, userId: s.asker.id, conversationId: conv, aiModelId: s.modelRow.id, providerId: s.provider.id, steps: 3, toolCounts: { search_notes: 1, read_note_outline: 1 }, end: "complete" });
    expect(typeof ok!.toolChars).toBe("number");
    expect(typeof ok!.ms).toBe("number");
    expect(ok).not.toHaveProperty("modelId");
    expect(ok).not.toHaveProperty("requestChars");
    expect(failed).toMatchObject({ end: "upstream_error", status: 500, bodyLength: JSON.stringify({ error: { message: UPSTREAM } }).length, urlHasCredentials: false });
    expect(typeof failed!.requestChars).toBe("number");
    expect(failed).not.toHaveProperty("modelId");
  });

  const marker = `in-stream-${randomUUID()}`;
  it.each([
    ["an error object alone", { error: { message: marker } }, JSON.stringify({ error: { message: marker } }).length],
    ["an error object beside a finish_reason error", { choices: [{ index: 0, delta: {}, finish_reason: "error" }], error: { message: marker } }, JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "error" }], error: { message: marker } }).length],
    ["a long error object", { error: { message: `${marker}${"m".repeat(3_000 - marker.length)}` } }, 2_048 + "...(truncated)".length],
  ])("an error inside a 200 stream (%s) ends upstream_error and logs only its length", async (_label, line, bodyLength) => {
    const s = await scene();
    s.setModel((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(line)}\n\n`);
    });
    const conv = await s.conversation();
    const { events } = await s.ask(conv, "hello");
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "error", code: "upstream_error", usage: expect.any(Object) });
    expect(answer.text).toBe("");
    expect(s.requests()).toHaveLength(1);
    expect(s.questionLines()[0]).toMatchObject({ end: "upstream_error", status: 200, bodyLength });
    expect(s.logText()).not.toContain(marker);
  });
});

describe("an internal error", () => {
  it("thrown outside the executor's catch ends the question internal, with one error line holding only the summary", async () => {
    const MARKER = `chat-internal-marker-${randomUUID()}`;
    const s = await scene({
      executorHook: name => {
        if (name === "read_note_outline") throw new Error(MARKER);
      },
    });
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Outline", BLOCKS);
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : textReply("never")));
    const conv = await s.conversation();
    const mark = s.kaMark();
    const { events } = await s.ask(conv, "outline please");
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "error", code: "internal", usage: expect.any(Object) });
    expect(answer).toMatchObject({ text: "", status: "error", code: "internal" });
    const errors = s.logs.filter(l => l.level === 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ end: "internal", name: "Error", code: null, constraint: null });
    const [line] = s.questionLines();
    expect(line).toMatchObject({ end: "internal" });
    expect(line).not.toHaveProperty("requestChars");
    expect(s.logText()).not.toContain(MARKER);
    await s.expectKeepAliveCleared(mark);
  });
});

describe("text before a tool call", () => {
  it("is not stored when a later step answers", async () => {
    const s = await scene();
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Look", BLOCKS);
    s.setModel((_b, res, step) =>
      writeSse(res, step === 1 ? [c({ content: "looking first" }), ...callReply("read_note_outline", { note_id: n.id })] : textReply("the answer")),
    );
    const conv = await s.conversation();
    const { events } = await s.ask(conv, "look it up");
    const steps = events.filter(e => e.event === "delta" || e.event === "tool").map(e => `${e.event}:${String(e.data.step)}`);
    expect(steps).toEqual(["delta:1", "tool:1", "delta:2"]);
    const { answer, end } = await s.saved(conv, events);
    expect(end.status).toBe("complete");
    expect(answer.text).toBe("the answer");
  });

  it("is not stored when the question stops after a tool call has started", async () => {
    const s = await scene();
    let headSent = false;
    s.setModel((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify(c({ content: "looking first" }))}\n\n` +
          `data: ${JSON.stringify(c({ tool_calls: [{ index: 0, id: "call_x", type: "function", function: { name: "read_note_outline", arguments: '{"note_' } }] }))}\n\n`,
      );
      headSent = true;
    });
    const conv = await s.conversation();
    const q = await s.open(conv, "look it up");
    await until("the call head", () => headSent && q.body().includes("looking first"));
    await sleep(100);
    q.close();
    const answer = await s.storedAnswer(conv);
    expect(answer).toMatchObject({ text: "", status: "stopped", code: "aborted" });
    await sleep(300);
    expect(s.requests()).toHaveLength(1);
  });
});

describe("keep-alive", () => {
  const thinking = (_b: ChatRequestBody, res: http.ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    let i = 0;
    const t = setInterval(() => {
      i += 1;
      if (i <= 12) {
        res.write(`data: ${JSON.stringify(c({ reasoning_content: "." }))}\n\n`);
        return;
      }
      clearInterval(t);
      res.end(`data: ${JSON.stringify(c({ content: "after thinking" }))}\n\ndata: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
    }, 50);
    res.on("close", () => clearInterval(t));
  };
  const withoutIds = (events: Ev[]) => events.map(e => ({ event: e.event, data: Object.fromEntries(Object.entries(e.data).filter(([k]) => !["id", "userMessageId", "messageId"].includes(k))) }));

  it("goes out while the model thinks, only between conversation and end, and changes nothing else", async () => {
    const s = await scene({ keepAliveMs: 100 });
    s.setModel(thinking);
    const conv = await s.conversation();
    const before = s.chargesFor(s.asker.id);
    const { res, events } = await s.ask(conv, "think first");
    const body = res.body;
    const firstKeepAlive = body.indexOf(KEEP_ALIVE);
    expect(firstKeepAlive).toBeGreaterThan(body.indexOf("event: conversation"));
    expect(body.lastIndexOf(KEEP_ALIVE)).toBeLessThan(body.indexOf("event: end"));
    expect(body.slice(body.indexOf("event: end")).includes(KEEP_ALIVE)).toBe(false);
    const charged = s.chargesFor(s.asker.id) - before;
    const { answer } = await s.saved(conv, events);

    const plain = await scene({ keepAliveMs: "default" });
    plain.setModel(thinking);
    const plainConv = await plain.conversation();
    const plainBefore = plain.chargesFor(plain.asker.id);
    const p = await plain.ask(plainConv, "think first");
    expect(p.res.body.includes(KEEP_ALIVE)).toBe(false);
    expect(withoutIds(events)).toEqual(withoutIds(p.events));
    expect((await plain.saved(plainConv, p.events)).answer.text).toBe(answer.text);
    expect(plain.chargesFor(plain.asker.id) - plainBefore).toBe(charged);
  });

  /** Timers of exactly `ms` run on a clock only the test moves; all others stay real. */
  const manualTimers = (ms: number) => {
    const waiting = new Map<unknown, { at: number; fire: () => void }>();
    let now = 0;
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fire: () => void, delay?: number, ...args: unknown[]) => {
      if (delay !== ms) return realSet(fire, delay, ...(args as []));
      const handle = { unref: () => handle };
      waiting.set(handle, { at: now + ms, fire });
      return handle;
    }) as never);
    const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle: never) => {
      if (!waiting.delete(handle)) realClear(handle);
    }) as never);
    onTestFinished(() => {
      set.mockRestore();
      clear.mockRestore();
    });
    return {
      advance(by: number) {
        now += by;
        for (const [handle, t] of [...waiting]) {
          if (t.at > now) continue;
          waiting.delete(handle);
          t.fire();
        }
      },
    };
  };

  it("is not written while events keep going out, and is after a whole quiet interval", async () => {
    // Unlike any other delay in the process, so that only the keep-alive timer is manual.
    const intervalMs = 123_457;
    const clock = manualTimers(intervalMs);
    const s = await scene({ keepAliveMs: intervalMs });
    let upstream: http.ServerResponse | undefined;
    s.setModel((_b, res) => {
      writeSse(res, [], { done: false, keepOpen: true });
      res.flushHeaders();
      upstream = res;
    });
    const q = await s.open(await s.conversation(), "talk");
    await until("the model request", () => upstream !== undefined);
    for (let i = 1; i <= 5; i += 1) {
      clock.advance(intervalMs * 0.6);
      upstream!.write(`data: ${JSON.stringify(c({ content: `word${i} ` }))}\n\n`);
      await until(`event ${i}`, () => q.body().includes(`word${i} `));
    }
    expect(q.body().includes(KEEP_ALIVE)).toBe(false);

    clock.advance(intervalMs);
    await until("the keep-alive line", () => q.body().includes(KEEP_ALIVE));
    upstream!.end(`data: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
    await until("the end", () => q.body().includes("event: end"));
  });
});

describe("the read limit is shared with MCP and REST in the real app", () => {
  it("reads in chat count against the same contentRead bucket", async () => {
    const s = await scene();
    await s.ctx.siteLimits.update(s.admin.id, { rateContentRead: 12 });
    const n = await seedIndexedNote(s.ctx.db, { ownerId: s.asker.id }, "Shared", BLOCKS);
    const { token } = await seedTokenForUser(s.ctx.db, s.asker.id, "notes:read");
    for (let i = 0; i < 11; i += 1) expect((await getContent(s.ctx.app, n.id, token)).statusCode).toBe(200);
    s.setModel((_b, res, step) =>
      writeSse(res, step === 1 ? callReply("read_note_outline", { note_id: n.id }) : step === 2 ? callReply("read_note_outline", { note_id: n.id }, "call_again") : textReply("read twice")),
    );
    expect((await s.ask(await s.conversation(), "read twice")).events.at(-1)!.data).toMatchObject({ status: "complete" });
    const firstResult = JSON.parse(toolMessages(s.requests()[1]!).at(-1)!) as Record<string, unknown>;
    expect(firstResult.code).toBeUndefined();
    expect(firstResult).toHaveProperty("sections");
    expect(JSON.parse(toolMessages(s.requests()[2]!).at(-1)!)).toMatchObject({ code: "too_many_requests" });
    expect((await getContent(s.ctx.app, n.id, token)).statusCode).toBe(429);
    expect((await callTool(s.ctx.app, { token }, "read_note_outline", { note_id: n.id })).structuredContent?.code).toBe("too_many_requests");
  });
});

describe("an exception in the route after the stream starts", () => {
  it("stores an empty internal answer, ends with its id, logs only the summary and frees the slot", async () => {
    const MARKER = `route-internal-marker-${randomUUID()}`;
    const s = await scene();
    const conv = await s.conversation();
    const realSelect = s.ctx.db.select.bind(s.ctx.db);
    // The history query is the only select of exactly { id, seq, role, text, usage, note } on this request.
    const spy = vi.spyOn(s.ctx.db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      if (fields !== undefined && Object.keys(fields).join(",") === "id,seq,role,text,usage,note") throw new Error(MARKER);
      return realSelect(fields as never);
    }) as never);
    const mark = s.kaMark();
    const { events } = await s.ask(conv, "boom");
    spy.mockRestore();
    const { answer, end } = await s.saved(conv, events);
    expect(end).toEqual({ messageId: answer.id, status: "error", code: "internal" });
    expect(answer).toMatchObject({ text: "", status: "error", code: "internal", sourceNoteIds: [] });
    expect(events.filter(e => e.event === "end")).toHaveLength(1);
    expect(s.requests()).toHaveLength(0);
    const errors = s.logs.filter(l => l.level === 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ end: "internal", name: "Error", code: null, constraint: null });
    expect(s.questionLines()).toHaveLength(1);
    expect(s.questionLines()[0]).toMatchObject({ end: "internal", aiModelId: s.modelRow.id });
    expect(s.logText()).not.toContain(MARKER);
    await s.expectKeepAliveCleared(mark);
    expect((await s.ask(conv, "again")).events.at(-1)!.data).toMatchObject({ status: "complete" });
  });
});

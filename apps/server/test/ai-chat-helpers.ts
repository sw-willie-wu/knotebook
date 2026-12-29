import type http from "node:http";
import { onTestFinished } from "vitest";
import { eq } from "drizzle-orm";
import type { ChatWriteMode } from "@knotebook/shared";
import { toolCheckFingerprint } from "../src/ai/chat/tool-check.js";
import type { AppConfig } from "../src/config.js";
import { aiConversations, aiModels, aiProviders, siteSettings } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { cookieOf, seedUser, type SeededUser } from "./group-helpers.js";
import { buildCollabTestApp, testConfig } from "./helpers.js";
import { startFakeExtractor } from "./helpers/fake-extractor.js";
import { c, startFakeUpstream, textReply, writeSse, type ChatRequestBody } from "./unit/chat-upstream-fake.js";

export type ChatEvent = { event: string; data: Record<string, unknown> };
export type ChatModel = (body: ChatRequestBody, res: http.ServerResponse, step: number) => void;

export function parseChatSse(body: string): ChatEvent[] {
  return body.split("\n\n").flatMap(frame => {
    const event = /^event: (.+)$/m.exec(frame);
    const data = /^data: (.+)$/m.exec(frame);
    return event && data ? [{ event: event[1]!, data: JSON.parse(data[1]!) as Record<string, unknown> }] : [];
  });
}

/** A collab app with chat turned on, a checked model on a fake upstream, and an admin to change site limits. */
export async function chatApp(o: { limiters?: Partial<Limiters>; storageLockTimeoutMs?: number; extractor?: boolean; beforeTake?: () => Promise<void>; app?: Parameters<typeof buildCollabTestApp>[0] } = {}) {
  let config: AppConfig | undefined;
  if (o.extractor) {
    const fake = await startFakeExtractor();
    onTestFinished(async () => {
      await fake.close();
    });
    config = { ...testConfig, extractor: { url: fake.url, secret: fake.secret } };
  }
  const ctx = await buildCollabTestApp({
    ...o.app,
    ...(o.limiters ? { limiters: o.limiters } : {}),
    ...(o.storageLockTimeoutMs !== undefined ? { storageLockTimeoutMs: o.storageLockTimeoutMs } : {}),
    ...(config ? { config } : {}),
    ...(o.beforeTake ? { chatBeforeTakeTestHook: o.beforeTake } : {}),
  });
  if (o.extractor) await ctx.app.extraction.health()!.checkNow();
  let model: ChatModel = (_b, res) => writeSse(res, textReply("ok"));
  let base = 0;
  const up = await startFakeUpstream((b, res, n) => model(b, res, n - base));
  const setModel = (m: ChatModel): void => {
    base = up.requests.length;
    model = m;
  };
  const [provider] = await ctx.db.insert(aiProviders).values({ name: "Test Provider", type: "openai_compatible", baseUrl: up.baseUrl, apiKeyEncrypted: null, enabled: true }).returning();
  await ctx.db.insert(aiModels).values({
    providerId: provider!.id,
    modelId: "model-a",
    displayName: "Model A",
    purpose: "chat",
    isDefault: true,
    enabled: true,
    toolCheck: "supported",
    toolCheckAt: new Date(),
    toolCheckFingerprint: toolCheckFingerprint(provider!, { modelId: "model-a" }),
  });
  await ctx.db.update(siteSettings).set({ aiChatEnabled: true });
  const admin = await seedUser(ctx.db, { isAdmin: true });

  const call = async (u: SeededUser, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) =>
    ctx.app.inject({ method, url, cookies: await cookieOf(u.id), ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  const create = async (u: SeededUser): Promise<string> => {
    const res = await call(u, "POST", "/api/ai/chat/conversations", {});
    if (res.statusCode !== 201) throw new Error(`create conversation: ${res.statusCode} ${res.body}`);
    return (res.json() as { id: string }).id;
  };
  const ask = async (u: SeededUser, conversationId: string, question: string, extra: { references_only?: boolean; write_mode?: ChatWriteMode; edits?: true; note_id?: string } = {}) => {
    const res = await call(u, "POST", "/api/ai/chat/questions", { conversation_id: conversationId, question, ...extra });
    return { res, events: res.statusCode === 200 ? parseChatSse(res.body) : [] };
  };
  /** The next question streams one chunk and then waits until `finish()`. */
  const holdNext = () => {
    let held: http.ServerResponse | undefined;
    setModel((_b, res) => {
      writeSse(res, [c({ content: "partial " })], { done: false, keepOpen: true });
      held = res;
    });
    return {
      started: () => held !== undefined,
      finish: () => {
        held!.write(`data: ${JSON.stringify(c({ content: "done" }))}\n\ndata: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
        held!.end();
      },
    };
  };
  /** Every next question streams one chunk and waits until `finish(i)`; `i` counts questions in the order they reach the model. */
  const holdEach = () => {
    const held: http.ServerResponse[] = [];
    setModel((_b, res) => {
      writeSse(res, [c({ content: "partial " })], { done: false, keepOpen: true });
      held.push(res);
    });
    return {
      started: () => held.length,
      finish: (i: number) => {
        held[i]!.write(`data: ${JSON.stringify(c({ content: "done" }))}\n\ndata: ${JSON.stringify(c({}, "stop"))}\n\ndata: [DONE]\n\n`);
        held[i]!.end();
      },
    };
  };
  const setUpdatedAt = (conversationId: string, at: Date) => ctx.db.update(aiConversations).set({ updatedAt: at }).where(eq(aiConversations.id, conversationId));

  return { ctx, up, setModel, admin, call, create, ask, holdNext, holdEach, setUpdatedAt };
}

export async function until(label: string, check: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

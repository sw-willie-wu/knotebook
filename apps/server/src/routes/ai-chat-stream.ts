import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import { createSseKeepAlive } from "../ai/chat/keep-alive.js";
import type { RunningChatQuestions } from "../ai/chat/running.js";
import type { Db } from "../db/index.js";
import { aiConversations, siteSettings } from "../db/schema.js";
import { sendError } from "../http/errors.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import type { SiteLimits } from "../site-limits/store.js";

export const NO_ROUTE_MESSAGE = "No endpoint matches this method and path.";
export const CONVERSATION_NOT_FOUND_MESSAGE = "No conversation with that id.";
export const TOO_MANY_REQUESTS_MESSAGE = "Too many requests. Wait a moment and try again.";
export const BUSY_MESSAGE = "This conversation is still being answered or condensed. Wait for it to finish; an answer can also be stopped.";
const ANSWERING_LIMIT_MESSAGE = "You already have the most conversations being answered at once. Wait for one to finish, or stop one.";

export async function chatEnabled(db: Db): Promise<boolean> {
  const [row] = await db.select({ enabled: siteSettings.aiChatEnabled }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
  return row?.enabled === true;
}

/** `ids` come from the registry, so they are already the asker's own; the user filter keeps it so if that changes. */
async function answeringTitles(db: Db, userId: string, ids: readonly string[]): Promise<Array<{ id: string; title: string | null }>> {
  const rows = await db.select({ id: aiConversations.id, title: aiConversations.title }).from(aiConversations).where(and(eq(aiConversations.userId, userId), inArray(aiConversations.id, [...ids])));
  const titles = new Map(rows.map(r => [r.id, r.title]));
  return ids.map(id => ({ id, title: titles.get(id) ?? null }));
}

/**
 * Takes a conversation the asker has been found to own; null once the refusal has been sent. `stop`: see `RunningChatQuestions.take`.
 * `deleting`: the `${userId}:${id}` of conversations a delete has accepted and not finished.
 */
export async function takeConversationOr409(
  deps: { db: Db; running: RunningChatQuestions; siteLimits: SiteLimits },
  deleting: ReadonlySet<string>,
  request: FastifyRequest,
  reply: FastifyReply,
  conversationId: string,
  stop: () => void,
): Promise<{ release(): void } | null> {
  const userId = request.user!.id;
  // No await from here to the take: a question either takes the conversation or sees it taken, and a delete either sees it taken or sets `deleting` first.
  if (deps.running.isAnswering(userId, conversationId)) {
    sendError(reply, 409, "chat_busy", BUSY_MESSAGE);
    return null;
  }
  if (deleting.has(`${userId}:${conversationId}`)) {
    sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
    return null;
  }
  const slot = deps.running.take(userId, request.sessionId!, conversationId, deps.siteLimits.get("aiChatAnsweringPerUser"), stop);
  if (slot.kind === "ok") return slot;
  if (slot.kind === "busy") sendError(reply, 409, "chat_busy", BUSY_MESSAGE);
  else reply.code(409).send({ error: { code: "chat_answering_limit", message: ANSWERING_LIMIT_MESSAGE, answering: await answeringTitles(deps.db, userId, slot.answering) } });
  return null;
}

/** Takes over the reply as an event stream. `gone` is aborted when the connection closes; `close` must run however the stream ends. */
export function openChatStream(
  deps: { keepAliveMs?: number; chatKeepAliveTestHook?: (e: "write" | "stop") => void },
  request: FastifyRequest,
  reply: FastifyReply,
  gone: AbortController,
): { send(event: string, data: unknown): void; close(): void } {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  // Without a listener, a write to a destroyed socket becomes an unhandled error event.
  raw.on("error", err => request.log.warn({ ...errorSummaryFields(err) }, "sse socket error"));
  const write = (chunk: string): boolean => {
    if (raw.destroyed || raw.writableEnded) return false;
    try {
      raw.write(chunk);
      return true;
    } catch {
      return false;
    }
  };
  const keepAlive = createSseKeepAlive(chunk => {
    deps.chatKeepAliveTestHook?.("write");
    write(chunk);
  }, deps.keepAliveMs);
  let keepAliveStopped = false;
  const stopKeepAlive = (): void => {
    if (keepAliveStopped) return;
    keepAliveStopped = true;
    keepAlive.stop();
    deps.chatKeepAliveTestHook?.("stop");
  };
  // The response's 'close', not the request's: see routes/ai.ts.
  const onClose = (): void => {
    stopKeepAlive();
    gone.abort();
  };
  raw.on("close", onClose);
  if (raw.destroyed) onClose();
  return {
    send(event, data) {
      if (write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) keepAlive.sent();
    },
    close() {
      stopKeepAlive();
      gone.abort();
      if (!raw.writableEnded) raw.end();
    },
  };
}

import type { FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq } from "drizzle-orm";
import { AI_CHAT_SSE_EVENTS, type ChatCondenseEndEvent } from "@knotebook/shared";
import { chatBudget } from "../ai/chat/budget.js";
import { loadSummary, type CondenseOutcome } from "../ai/chat/condense.js";
import { condenseState } from "../ai/chat/context.js";
import { chatQuestionLimits } from "../ai/chat/limits.js";
import { loadTurns } from "../ai/chat/load-turns.js";
import { condenseConversation } from "../ai/chat/make-room.js";
import { loadChatReadLookup } from "../ai/chat/record-view.js";
import { chatSummaryDto, conversationUsage, newestUsage, usageAfterCondensing } from "../ai/chat/usage-view.js";
import { aiConversations, aiMessages } from "../db/schema.js";
import { sendError } from "../http/errors.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import { UUID_RE } from "../notes/service.js";
import { chatModelOr503 } from "./ai-chat-model.js";
import { chatEnabled, CONVERSATION_NOT_FOUND_MESSAGE, NO_ROUTE_MESSAGE, openChatStream, takeConversationOr409, TOO_MANY_REQUESTS_MESSAGE } from "./ai-chat-stream.js";
import type { AiChatRouteDeps } from "./ai-chat.js";

const NOTHING_TO_CONDENSE_MESSAGE = "There is nothing in this conversation to condense.";

/** Condenses the earlier conversation when asked to (#779). `deleting`: see `takeConversationOr409`. */
export function condenseHandler(deps: AiChatRouteDeps, deleting: ReadonlySet<string>) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    const raw = (request.params as { id: string }).id;
    if (!UUID_RE.test(raw)) return sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
    const conversationId = raw.toLowerCase();
    if (!(await chatEnabled(deps.db))) return sendError(reply, 404, "not_found", NO_ROUTE_MESSAGE);
    const inUse = await chatModelOr503(deps, reply);
    if (inUse === null) return reply;
    const { model, provider, upstream } = inUse;
    const userId = request.user!.id;
    const [conversation] = await deps.db
      .select({ id: aiConversations.id })
      .from(aiConversations)
      .where(and(eq(aiConversations.id, conversationId), eq(aiConversations.userId, userId)))
      .limit(1);
    if (conversation === undefined) return sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
    await deps.chatBeforeTakeTestHook?.();

    const clientGone = new AbortController();
    const slot = await takeConversationOr409(deps, deleting, request, reply, conversationId, () => clientGone.abort());
    if (slot === null) return reply;
    try {
      // Read while holding the conversation: before that, a question elsewhere could still be adding to it.
      const turns = await loadTurns(deps.db, userId, conversationId, { applying: deps.applyingEdits, tellEdits: true });
      const earlier = await loadSummary(deps.db, conversationId);
      // Without a stored usage there is nothing to work the new one out from.
      const last = newestUsage(turns);
      if (last === null || condenseState(turns, earlier) !== "ready") {
        return reply.code(409).send({ error: { code: "nothing_to_condense", message: NOTHING_TO_CONDENSE_MESSAGE } });
      }
      if (!deps.limiters.aiChat.consume(userId)) return sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
      const q = chatQuestionLimits(deps.siteLimits);
      const budget = chatBudget({
        contextTokens: model.contextTokens,
        fixedChars: last.unit === "char" ? last.parts.fixed : 0,
        limits: { questionChars: deps.siteLimits.get("aiChatQuestionChars"), historyChars: q.historyChars, toolResultChars: q.toolResultChars },
      });
      const started = Date.now();
      // The request counted above pays for the first batch.
      let paid = true;
      const charge = (): boolean => {
        if (!paid) return deps.limiters.aiChat.consume(userId);
        paid = false;
        return true;
      };
      const stream = openChatStream(deps, request, reply, clientGone);
      try {
        const outcome: CondenseOutcome = await condenseConversation({
          db: deps.db, log: request.log, userId, conversationId, turns, earlier, budget, upstream, maxBytes: q.loop.responseBytes, charge,
          signal: clientGone.signal,
          timeoutMs: q.condenseTimeoutMs,
          onActivity: () => stream.send(AI_CHAT_SSE_EVENTS.activity, { state: "condensing" }),
          usageOf: summary => usageAfterCondensing(turns, last, summary),
        });
        // Nobody is left to tell when it was aborted.
        let end: ChatCondenseEndEvent | undefined = outcome.kind === "failed" ? { ok: false } : undefined;
        if (outcome.kind === "ok") {
          const stored = (await loadSummary(deps.db, conversationId))!;
          const rows = await deps.db
            .select({ id: aiMessages.id, seq: aiMessages.seq, sourceNoteIds: aiMessages.sourceNoteIds, readRecord: aiMessages.readRecord })
            .from(aiMessages)
            .where(eq(aiMessages.conversationId, conversationId))
            .orderBy(asc(aiMessages.seq));
          const lookup = await loadChatReadLookup(deps.db, userId, rows.flatMap(r => r.sourceNoteIds), rows.flatMap(r => r.readRecord ?? []));
          end = { ok: true, usage: conversationUsage(turns, stored)!, summary: chatSummaryDto(stored, rows, lookup)! };
        }
        if (end !== undefined) stream.send(AI_CHAT_SSE_EVENTS.end, end);
        request.log.info({ userId, conversationId, aiModelId: model.id, providerId: provider.id, outcome: outcome.kind, ...(outcome.kind === "ok" ? { done: outcome.done } : {}), ms: Date.now() - started }, "AI chat conversation condensed by hand");
      } catch (err) {
        // No `end`: part of it may be stored, and a page told nothing reads the conversation again.
        request.log.error({ userId, conversationId, ...errorSummaryFields(err) }, "AI chat condensing ended with an internal error");
      } finally {
        stream.close();
      }
    } finally {
      slot.release();
    }
  };
}

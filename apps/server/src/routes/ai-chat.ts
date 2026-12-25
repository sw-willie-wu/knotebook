import type { FastifyInstance } from "fastify";
import { and, asc, count, eq, isNotNull, ne } from "drizzle-orm";
import { z } from "zod";
import { AI_CHAT_SSE_EVENTS, canonicalNotePath, type ChatEndCode, type ChatMessageStatus, type ChatStatusDto, type NoteReferenceDto } from "@knotebook/shared";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { aiConversationReferences, aiConversations, aiMessages, siteSettings } from "../db/schema.js";
import { AiKeyDecryptError, decryptApiKey } from "../ai/crypto.js";
import { loadAiSnapshot, resolveChatModel } from "../ai/resolve.js";
import type { AiRuntime } from "../ai/runtime.js";
import { buildChatHistory, buildStep0Block, step0UserMessage, type StoredTurn } from "../ai/chat/context.js";
import { createChatToolExecutor } from "../ai/chat/executor.js";
import { createSseKeepAlive } from "../ai/chat/keep-alive.js";
import { chatQuestionLimits } from "../ai/chat/limits.js";
import { runChatLoop, type ChatLoopResult, type ChatToolExecutor } from "../ai/chat/loop.js";
import { buildChatStrings } from "../ai/chat/strings.js";
import { buildChatTools } from "../ai/chat/tools.js";
import { insertAssistantMessageInTx, insertUserMessageInTx } from "../ai/chat/tx/conversations.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { fetchErrorSummary, urlHasCredentials } from "../lib/fetch-error-summary.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import { safeTarget } from "../lib/safe-target.js";
import { truncateCodeUnits } from "../mcp/limits.js";
import { buildMcpToolCtx } from "../mcp/session-ctx.js";
import { referenceForModel } from "../mcp/tools/list-note-references.js";
import { visibleNoteTargets } from "../notes/editing/candidates.js";
import { hasUnstorableChar } from "../oauth/storable.js";
import type { SiteLimits } from "../site-limits/store.js";
import type { McpRouteDeps } from "./mcp.js";

export interface AiChatRouteDeps {
  db: Db;
  config: AppConfig;
  runtime: AiRuntime;
  siteLimits: SiteLimits;
  /** The same object the MCP route gets, so chat reads share its limiter instances, write service, presence and hooks. */
  mcp: McpRouteDeps;
  publicOrigin: string;
  limiters: { aiChat: FixedWindowLimiter; edit: FixedWindowLimiter };
  /** Milliseconds; test-only. */
  keepAliveMs?: number;
  /** Test-only: runs before each tool call, outside the executor's own catch, so a throw ends the question as `internal`. */
  chatExecutorTestHook?: (name: string) => void | Promise<void>;
  chatKeepAliveTestHook?: (e: "write" | "stop") => void;
}

const questionBody = z.object({ conversation_id: z.string().uuid(), question: z.string() }).strict();

const NO_ROUTE_MESSAGE = "No endpoint matches this method and path.";
const AI_UNAVAILABLE_MESSAGE = "This AI service is unavailable right now. Contact the site admin.";
const TITLE_MAX = 200;

async function chatEnabled(db: Db): Promise<boolean> {
  const [row] = await db.select({ enabled: siteSettings.aiChatEnabled }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
  return row?.enabled === true;
}

/** Callers have checked that the conversation is the asker's. Filtered by what the asker can read now: an unreadable note keeps only its reference id. */
async function conversationNoteReferences(db: Db, userId: string, conversationId: string): Promise<NoteReferenceDto[]> {
  const rows = await db
    .select({ id: aiConversationReferences.id, noteId: aiConversationReferences.targetNoteId })
    .from(aiConversationReferences)
    .where(and(eq(aiConversationReferences.conversationId, conversationId), isNotNull(aiConversationReferences.targetNoteId)))
    .orderBy(asc(aiConversationReferences.addedAt), asc(aiConversationReferences.id));
  const visible = new Map((await visibleNoteTargets(db, userId, rows.map(r => r.noteId!))).map(t => [t.id, t]));
  return rows.map((r): NoteReferenceDto => {
    const t = visible.get(r.noteId!);
    return t === undefined
      ? { id: r.id, kind: "note", accessible: false }
      : { id: r.id, kind: "note", accessible: true, noteId: t.id, title: t.title, path: canonicalNotePath(t) };
  });
}

export function aiChatRoutes(deps: AiChatRouteDeps) {
  // In-process: one question per person across tabs; the seq of ai_messages relies on it, and DELETE checks it.
  const answering = new Map<string, string>();
  return async function register(app: FastifyInstance): Promise<void> {
    // Reading sections needs both; without editing, readNoteSection would throw only after authorizeNoteRead charged contentRead.
    const canRead = deps.mcp.collab !== undefined && deps.mcp.editing !== undefined;

    app.get("/api/ai/chat/status", { preHandler: app.authenticate }, async (): Promise<ChatStatusDto> => {
      const questionMaxChars = deps.siteLimits.get("aiChatQuestionChars");
      const enabled = await chatEnabled(deps.db);
      if (!canRead) return { enabled, available: false, reason: "reading_unavailable", questionMaxChars };
      const resolved = resolveChatModel(await loadAiSnapshot(deps.db));
      return resolved.ok ? { enabled, available: true, questionMaxChars } : { enabled, available: false, reason: resolved.reason, questionMaxChars };
    });

    if (!canRead) return;

    /** Everything that can fail with an HTTP error happens before reply.hijack(); afterwards every ending is an `end` event. */
    app.post("/api/ai/chat/questions", { preHandler: app.authenticate }, async (request, reply) => {
      const parsed = questionBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const question = parsed.data.question.trim();
      const questionMax = deps.siteLimits.get("aiChatQuestionChars");
      if (question.length === 0 || question.length > questionMax) {
        return sendError(reply, 400, "invalid_body", `A question must be 1 to ${questionMax} characters, not counting spaces at either end.`);
      }
      // Refused, not stripped: this is what the person typed. Only model text is cleaned before it is stored.
      if (hasUnstorableChar(question)) return sendError(reply, 400, "invalid_body", "The question contains a character that can't be stored.");

      if (!(await chatEnabled(deps.db))) return sendError(reply, 404, "not_found", NO_ROUTE_MESSAGE);

      const resolved = resolveChatModel(await loadAiSnapshot(deps.db));
      if (!resolved.ok) {
        return reply.code(503).send({ error: { code: "ai_chat_unavailable", message: "AI chat isn't available on this site right now. Contact the site admin.", reason: resolved.reason } });
      }
      const { model, provider } = resolved;
      // resolveChatModel doesn't look at the degraded set, so a changed APP_SECRET stops chat here.
      if (deps.runtime.degraded.has(provider.id)) return sendError(reply, 503, "provider_unavailable", AI_UNAVAILABLE_MESSAGE);
      // Before the question is stored, so a key that can't be decrypted leaves no question without an answer. A NULL key is allowed (local servers).
      let apiKey: string | undefined;
      if (provider.apiKeyEncrypted !== null) {
        try {
          apiKey = decryptApiKey(deps.config.appSecret, provider.apiKeyEncrypted, provider.id);
        } catch (err) {
          if (!(err instanceof AiKeyDecryptError)) throw err;
          deps.runtime.degraded.add(provider.id);
          return sendError(reply, 503, "provider_unavailable", AI_UNAVAILABLE_MESSAGE);
        }
      }

      const user = request.user!;
      const userId = user.id;
      const conversationId = parsed.data.conversation_id.toLowerCase();
      const [conversation] = await deps.db
        .select({ title: aiConversations.title })
        .from(aiConversations)
        .where(and(eq(aiConversations.id, conversationId), eq(aiConversations.userId, userId)))
        .limit(1);
      if (conversation === undefined) return sendError(reply, 404, "not_found", "No conversation with that id.");
      const [stored] = await deps.db.select({ n: count() }).from(aiMessages).where(eq(aiMessages.conversationId, conversationId));
      // This question adds two messages: the question and its answer.
      if (stored!.n >= deps.siteLimits.get("aiChatMessagesPerConversation") - 1) {
        return sendError(reply, 409, "conversation_full", "This conversation can't take more questions. Start a new conversation.");
      }

      if (answering.has(userId)) return sendError(reply, 409, "chat_busy", "Another of your questions is still being answered. Wait for it to finish.");
      answering.set(userId, conversationId);
      try {
        if (!deps.limiters.aiChat.consume(userId)) {
          return sendError(reply, 429, "too_many_requests", "Too many requests. Wait a moment and try again.");
        }
        const text = question;
        const title = truncateCodeUnits(question, TITLE_MAX).text;
        let userMessageId: string;
        try {
          userMessageId = await deps.db.transaction(tx => insertUserMessageInTx(tx, { conversationId, text, title }));
        } catch (err) {
          // Deleted from another tab, or by retention, after the lookup above.
          if (errorSummaryFields(err).code === "23503") return sendError(reply, 404, "not_found", "No conversation with that id.");
          throw err;
        }
        // Read once: a change saved while this question runs applies from the next question.
        const q = chatQuestionLimits(deps.siteLimits);
        const started = Date.now();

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
        const send = (event: string, data: unknown): void => {
          if (write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) keepAlive.sent();
        };
        const clientGone = new AbortController();
        // The response's 'close', not the request's: see routes/ai.ts.
        const onClose = (): void => {
          stopKeepAlive();
          clientGone.abort();
        };
        raw.on("close", onClose);
        if (raw.destroyed) onClose();

        // Set before the first try, so a throw after a failed save neither stores a second answer nor sends a second end.
        let answerTried = false;
        const saveAnswer = async (a: { conversationId: string; text: string; status: ChatMessageStatus; code: ChatEndCode | null; sourceNoteIds: readonly string[] }): Promise<string | null> => {
          answerTried = true;
          try {
            return await deps.db.transaction(tx => insertAssistantMessageInTx(tx, a));
          } catch (err) {
            request.log.error({ userId, conversationId, ...errorSummaryFields(err) }, "AI chat answer could not be saved");
            return null;
          }
        };
        try {
          send(AI_CHAT_SSE_EVENTS.conversation, { id: conversationId, title: conversation.title ?? title, userMessageId });

          const turns = await deps.db
            .select({ role: aiMessages.role, text: aiMessages.text })
            .from(aiMessages)
            .where(and(eq(aiMessages.conversationId, conversationId), ne(aiMessages.id, userMessageId)))
            .orderBy(asc(aiMessages.seq));
          const history = buildChatHistory(turns as StoredTurn[], q.historyChars);

          // Built per question from the session: never cached across questions or people.
          const ctx = buildMcpToolCtx(app, deps.mcp, deps.publicOrigin, { log: request.log, userId, userHandle: user.handle, tokenId: null, authKind: "session", tokenScope: null });
          // From the context, not config, so the tools offered always match what the context can read.
          const hasExtractor = ctx.attachmentText !== null;

          const refs = await conversationNoteReferences(deps.db, userId, conversationId);
          const readable = refs.filter(r => r.accessible).map(referenceForModel);
          const inaccessible = refs.length - readable.length;
          const block = buildStep0Block(readable, inaccessible, { referencesListChars: q.referencesListChars, toolResultChars: q.loop.toolResultChars });
          if (block !== null) {
            send(AI_CHAT_SSE_EVENTS.tool, { step: 0, display: { kind: "conversation_references", notes: block.sent.length, files: 0, links: 0, inaccessible, more: block.more } });
          }

          const tools = createChatToolExecutor({ ctx, limits: q.tools, hasExtractor });
          const hook = deps.chatExecutorTestHook;
          const executor: ChatToolExecutor =
            hook === undefined
              ? tools
              : {
                  has: name => tools.has(name),
                  async run(name, args, budget, signal) {
                    await hook(name);
                    return tools.run(name, args, budget, signal);
                  },
                };

          const result: ChatLoopResult = await runChatLoop({
            upstream: { baseUrl: provider.baseUrl, apiKey, model: model.modelId, hasStoredKey: provider.apiKeyEncrypted !== null },
            system: buildChatStrings({ hasExtractor }).system,
            history,
            user: step0UserMessage(block, question),
            preloadedToolChars: block?.chars ?? 0,
            tools: buildChatTools(q.tools, { hasExtractor }),
            executor,
            limits: q.loop,
            signal: clientGone.signal,
            chargeStep: () => deps.limiters.aiChat.consume(userId),
            emit: e => (e.type === "delta" ? send(AI_CHAT_SSE_EVENTS.delta, { step: e.step, text: e.text }) : send(AI_CHAT_SSE_EVENTS.tool, { step: e.step, display: e.display })),
          });

          const answer = {
            conversationId,
            // Postgres text can't hold U+0000; the rest is kept exactly as the model wrote it and is never rendered here.
            text: result.answer.replaceAll("\u0000", ""),
            status: result.status,
            code: result.code ?? null,
            sourceNoteIds: result.sourceNoteIds,
          };
          const messageId = await saveAnswer(answer);
          if (messageId === null) send(AI_CHAT_SSE_EVENTS.end, { messageId: null, status: "error", code: "save_failed" });
          else send(AI_CHAT_SSE_EVENTS.end, { messageId, status: result.status, ...(result.code ? { code: result.code } : {}) });

          const failure = result.upstreamFailure;
          // Never the error itself or its body: a fetch error can carry user:pass@ from the base URL, and the body can echo the request, which holds note text.
          const upstreamFields =
            failure === undefined
              ? {}
              : {
                  requestChars: failure.requestChars,
                  status: failure.status,
                  bodyLength: failure.bodyLength,
                  target: safeTarget(provider.baseUrl),
                  urlHasCredentials: urlHasCredentials(provider.baseUrl),
                  ...fetchErrorSummary(failure.error),
                };
          request.log.info({ userId, conversationId, aiModelId: model.id, providerId: provider.id, steps: result.steps, toolCounts: result.toolCounts, toolChars: result.toolChars, end: messageId === null ? "save_failed" : (result.code ?? "complete"), ms: Date.now() - started, ...upstreamFields }, "AI chat question");
          if (result.code === "internal") {
            // Only the summary: the message of a non-database error can carry note text or query parameters.
            request.log.error({ userId, conversationId, end: "internal", ...errorSummaryFields(result.internalError) }, "AI chat question ended with an internal error");
          }
        } catch (err) {
          request.log.error({ userId, conversationId, end: "internal", ...errorSummaryFields(err) }, "AI chat question ended with an internal error");
          if (!answerTried) {
            const messageId = await saveAnswer({ conversationId, text: "", status: "error", code: "internal", sourceNoteIds: [] });
            send(AI_CHAT_SSE_EVENTS.end, messageId === null ? { messageId: null, status: "error", code: "save_failed" } : { messageId, status: "error", code: "internal" });
            request.log.info({ conversationId, userId, aiModelId: model.id, providerId: provider.id, end: messageId === null ? "save_failed" : "internal", ms: Date.now() - started }, "AI chat question");
          }
        } finally {
          stopKeepAlive();
          clientGone.abort();
          if (!raw.writableEnded) raw.end();
        }
      } finally {
        answering.delete(userId);
      }
    });
  };
}

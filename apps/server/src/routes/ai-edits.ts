import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { AI_SSE_EVENTS, type EditActionResult } from "@knotebook/shared";
import { AiKeyDecryptError, decryptApiKey } from "../ai/crypto.js";
import { loadAiSnapshot, resolveChatModel } from "../ai/resolve.js";
import type { AiRuntime } from "../ai/runtime.js";
import { createSseKeepAlive } from "../ai/chat/keep-alive.js";
import { chatQuestionLimits } from "../ai/chat/limits.js";
import { generateReplacement, prepareRegeneration, RegenerateError, saveRegeneration, type RegenerateDeps } from "../ai/edits/regenerate.js";
import { applySuggestions, dropSuggestions, revertSuggestions, type EditServiceDeps } from "../ai/edits/service.js";
import { loadEditSuggestions, suggestionNoteIds } from "../ai/edits/view.js";
import type { AppConfig } from "../config.js";
import { siteSettings } from "../db/schema.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import type { McpToolCtx } from "../mcp/context.js";
import { buildMcpToolCtx } from "../mcp/session-ctx.js";
import { ParserBusyError } from "../notes/editing/parse-core.js";
import { resolveNoteAccess, UUID_RE } from "../notes/service.js";
import type { SiteLimits } from "../site-limits/store.js";
import type { McpRouteDeps } from "./mcp.js";

export interface AiEditRouteDeps extends EditServiceDeps {
  /** The same object the chat and MCP routes get, so writes share the write queue and the hooks. */
  mcp: McpRouteDeps;
  publicOrigin: string;
  limiters: { edit: FixedWindowLimiter; contentRead: FixedWindowLimiter; aiChat: FixedWindowLimiter };
  config: AppConfig;
  runtime: AiRuntime;
  siteLimits: SiteLimits;
  /** Test-only. */
  budgetMs?: number;
  /** Milliseconds; test-only. */
  keepAliveMs?: number;
}

// Writing many places of a large note can outlast a reverse proxy's read timeout.
const REQUEST_BUDGET_MS = 20_000;

// An id that isn't a UUID is answered like a missing one.
const idsBody = z.object({ ids: z.array(z.string()).min(1).max(40) }).strict();

const NO_ROUTE_MESSAGE = "No endpoint matches this method and path.";
const AI_UNAVAILABLE_MESSAGE = "This AI service is unavailable right now. Contact the site admin.";
const NOT_FOUND_MESSAGE = "No suggested change with that id.";

// Not `sendError`: some of these codes are not in ERROR_CODES, since the page words them itself or falls back.
const refuse = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply => reply.code(status).send({ error: { code, message } });

/** Only regenerating sends anything to the AI provider, so the others work while chat is turned off. */
export function aiEditRoutes(deps: AiEditRouteDeps) {
  const generating = new Set<string>();
  const deciding = { ...deps, generating };
  return async function register(app: FastifyInstance): Promise<void> {
    const budgetMs = deps.budgetMs ?? REQUEST_BUDGET_MS;
    const ctxOf = (request: FastifyRequest): McpToolCtx =>
      buildMcpToolCtx(app, deps.mcp, deps.publicOrigin, { log: request.log, userId: request.user!.id, userHandle: request.user!.handle, tokenId: null, authKind: "session", tokenScope: null });

    const action = (path: string, run: (request: FastifyRequest, ids: string[]) => Promise<EditActionResult[]>): void => {
      app.post(path, { preHandler: app.authenticate }, async (request, reply): Promise<FastifyReply> => {
        const parsed = idsBody.safeParse(request.body);
        if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
        const userId = request.user!.id;
        const noteIds = await suggestionNoteIds(deps.db, userId, parsed.data.ids.filter(id => UUID_RE.test(id)));
        // One per note, all or none, so that a refused request has changed nothing.
        if (!deps.limiters.edit.consumeMany(userId, Math.max(1, noteIds.length))) return sendError(reply, 429, "too_many_requests", "Too many writes. Wait a moment and try again.");
        return reply.send({ results: await run(request, parsed.data.ids) });
      });
    };

    action("/api/ai/edit-suggestions/apply", (request, ids) => applySuggestions(deciding, { ctx: ctxOf(request), ids, budgetMs }));
    action("/api/ai/edit-suggestions/drop", (request, ids) => dropSuggestions(deciding, { userId: request.user!.id, ids }));
    action("/api/ai/edit-suggestions/revert", (request, ids) => revertSuggestions(deps, { ctx: ctxOf(request), ids, budgetMs }));

    const { collab, editing } = deps.mcp;
    // Reading the note's text needs both, as chat's own routes do.
    if (collab !== undefined && editing !== undefined) regenerateRoute(app, { db: deps.db, collab, editing }, deps, generating);

    app.get("/api/notes/:id/edit-suggestions", { preHandler: app.authenticate }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.user!.id;
      if ((await resolveNoteAccess(deps.db, userId, id)).role === "none") return sendError(reply, 404, "not_found", "Note not found.");
      // After the role check, as for the note's edit history: a 404 costs nothing.
      if (!deps.limiters.contentRead.consume(userId)) return sendError(reply, 429, "too_many_requests", "Too many reads. Wait a moment and try again.");
      return reply.send({ suggestions: await loadEditSuggestions({ db: deps.db, collab: deps.mcp.collab, applying: deps.applying }, userId, id.toLowerCase()) });
    });
  };
}

/** Everything that can fail with an HTTP error happens before reply.hijack(); afterwards a failure is an `error` event. */
function regenerateRoute(app: FastifyInstance, domain: RegenerateDeps, deps: AiEditRouteDeps, generating: Set<string>): void {
  app.post("/api/ai/edit-suggestions/:id/regenerate", { preHandler: app.authenticate }, async (request, reply) => {
    const [settings] = await deps.db.select({ enabled: siteSettings.aiChatEnabled }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
    if (settings?.enabled !== true) return sendError(reply, 404, "not_found", NO_ROUTE_MESSAGE);
    const resolved = resolveChatModel(await loadAiSnapshot(deps.db));
    if (!resolved.ok) {
      return reply.code(503).send({ error: { code: "ai_chat_unavailable", message: "AI chat isn't available on this site right now. Contact the site admin.", reason: resolved.reason } });
    }
    const { model, provider } = resolved;
    if (deps.runtime.degraded.has(provider.id)) return sendError(reply, 503, "provider_unavailable", AI_UNAVAILABLE_MESSAGE);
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

    const userId = request.user!.id;
    const id = (request.params as { id: string }).id.toLowerCase();
    // Before looking at what is held: someone else's id must not read as busy.
    if (!UUID_RE.test(id) || (await suggestionNoteIds(deps.db, userId, [id])).length === 0) return sendError(reply, 404, "not_found", NOT_FOUND_MESSAGE);
    // No await between the two, so two requests can't take the same one.
    if (deps.applying.has(id) || generating.has(id)) return refuse(reply, 409, "busy", "This change is being written or generated. Try again in a moment.");
    generating.add(id);
    let held = true;
    const release = (): void => {
      if (held) generating.delete(id);
      held = false;
    };
    try {
      const q = chatQuestionLimits(deps.siteLimits);
      let prepared: Awaited<ReturnType<typeof prepareRegeneration>>;
      try {
        prepared = await prepareRegeneration(domain, { userId, id, maxChars: q.loop.toolResultChars, consume: () => deps.limiters.aiChat.consume(userId) });
      } catch (err) {
        if (err instanceof RegenerateError) return refuse(reply, err.status, err.code, err.message);
        if (err instanceof ParserBusyError) return sendError(reply, 503, "server_busy", "The server is busy. Try again in a moment.");
        throw err;
      }

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
      // Without a listener, a write to a destroyed socket becomes an unhandled error event.
      raw.on("error", err => request.log.warn({ ...errorSummaryFields(err) }, "sse socket error"));
      const write = (chunk: string): void => {
        if (raw.destroyed || raw.writableEnded) return;
        try {
          raw.write(chunk);
        } catch {
          /* client gone */
        }
      };
      const keepAlive = createSseKeepAlive(write, deps.keepAliveMs);
      const send = (event: string, data: unknown): void => {
        write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        keepAlive.sent();
      };
      const clientGone = new AbortController();
      let saving = false;
      // The response's 'close', not the request's: see routes/ai.ts.
      const onClose = (): void => {
        keepAlive.stop();
        clientGone.abort();
        // At once, so that what the person does right after stopping isn't refused as busy.
        if (!saving) release();
      };
      raw.on("close", onClose);
      if (raw.destroyed) onClose();
      try {
        const answer = await generateReplacement({
          upstream: { baseUrl: provider.baseUrl, apiKey, model: model.modelId, hasStoredKey: provider.apiKeyEncrypted !== null },
          limits: q.loop,
          messages: prepared.messages,
          signal: clientGone.signal,
          onText: text => send(AI_SSE_EVENTS.delta, { text }),
          log: fields => request.log.warn({ userId, suggestionId: id, aiModelId: model.id, providerId: provider.id, ...fields }, "AI chat change could not be generated again"),
        });
        const suggestion = await saveRegeneration(domain, {
          userId, id, prepared, answer,
          beforeWrite: () => {
            clientGone.signal.throwIfAborted();
            saving = true;
          },
        });
        send(AI_SSE_EVENTS.done, { suggestion });
      } catch (err) {
        if (!clientGone.signal.aborted) {
          if (err instanceof RegenerateError) send(AI_SSE_EVENTS.error, { code: err.code, message: err.message });
          else if (err instanceof ParserBusyError) send(AI_SSE_EVENTS.error, { code: "server_busy", message: "The server is busy. Try again in a moment." });
          else {
            request.log.error({ userId, suggestionId: id, ...errorSummaryFields(err) }, "AI chat change could not be generated again");
            send(AI_SSE_EVENTS.error, { code: "internal", message: "Something went wrong." });
          }
        }
      } finally {
        keepAlive.stop();
        if (!raw.writableEnded) raw.end();
      }
    } finally {
      release();
    }
  });
}

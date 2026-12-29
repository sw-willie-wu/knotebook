import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { EditActionResult } from "@knotebook/shared";
import { applySuggestions, dropSuggestions, revertSuggestions, type EditServiceDeps } from "../ai/edits/service.js";
import { loadEditSuggestions, suggestionNoteIds } from "../ai/edits/view.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import type { McpToolCtx } from "../mcp/context.js";
import { buildMcpToolCtx } from "../mcp/session-ctx.js";
import { resolveNoteAccess, UUID_RE } from "../notes/service.js";
import type { McpRouteDeps } from "./mcp.js";

export interface AiEditRouteDeps extends EditServiceDeps {
  /** The same object the chat and MCP routes get, so writes share the write queue and the hooks. */
  mcp: McpRouteDeps;
  publicOrigin: string;
  limiters: { edit: FixedWindowLimiter; contentRead: FixedWindowLimiter };
  /** Test-only. */
  budgetMs?: number;
}

// Writing many places of a large note can outlast a reverse proxy's read timeout.
const REQUEST_BUDGET_MS = 20_000;

// An id that isn't a UUID is answered like a missing one.
const idsBody = z.object({ ids: z.array(z.string()).min(1).max(40) }).strict();

/** None of these sends anything to the AI provider, so they work while chat is turned off. */
export function aiEditRoutes(deps: AiEditRouteDeps) {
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

    action("/api/ai/edit-suggestions/apply", (request, ids) => applySuggestions(deps, { ctx: ctxOf(request), ids, budgetMs }));
    action("/api/ai/edit-suggestions/drop", (request, ids) => dropSuggestions(deps, { userId: request.user!.id, ids }));
    action("/api/ai/edit-suggestions/revert", (request, ids) => revertSuggestions(deps, { ctx: ctxOf(request), ids, budgetMs }));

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

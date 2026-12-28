import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { ANSWER_NOT_FOUND, createFromDraft, DRAFT_BUSY, DRAFT_NOT_FOUND, findOwnDraft, saveAnswerAsNote, type ChatNoteDeps, type CreateChatNoteFailure, type CreateChatNoteOutcome, type NotePlace } from "../ai/chat/notes/create.js";
import { loadChatNotes } from "../ai/chat/notes/view.js";
import { normalizeConversationTitle, TITLE_MAX } from "../ai/chat/title.js";
import { aiChatNotes } from "../db/schema.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import type { McpToolCtx } from "../mcp/context.js";
import { buildMcpToolCtx } from "../mcp/session-ctx.js";
import { GROUP_ID } from "../notes/schemas.js";
import { UUID_RE } from "../notes/service.js";
import type { McpRouteDeps } from "./mcp.js";

export interface AiChatNoteRouteDeps extends ChatNoteDeps {
  /** The same object the chat and MCP routes get, so writes share the limiter, the write queue and the hooks. */
  mcp: McpRouteDeps;
  publicOrigin: string;
  limiters: { edit: FixedWindowLimiter };
}

// `folder_id` isn't checked to be a UUID: one that isn't is 404 folder_not_found, as in POST /api/notes.
const createBody = z.object({ title: z.string(), group_id: GROUP_ID.optional(), folder_id: z.string().optional() }).strict();
const stateBody = z.object({ state: z.enum(["draft", "dropped"]) }).strict();
const INVALID_TITLE_MESSAGE = `A title must be 1 to ${TITLE_MAX} characters after trimming, on one line, with no NUL or unpaired surrogate.`;
const ALREADY_CREATED_MESSAGE = "The note was already created from this draft.";

const refuse = (reply: FastifyReply, f: CreateChatNoteFailure): FastifyReply => sendError(reply, f.status, f.code, f.message);
/** Null for anything that isn't a UUID, answered like a missing id. */
const idOf = (request: FastifyRequest): string | null => {
  const { id } = request.params as { id: string };
  return UUID_RE.test(id) ? id.toLowerCase() : null;
};

/** None of these sends anything to the AI provider, so they work while chat is turned off. */
export function aiChatNoteRoutes(deps: AiChatNoteRouteDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    const ctxOf = (request: FastifyRequest): McpToolCtx =>
      buildMcpToolCtx(app, deps.mcp, deps.publicOrigin, { log: request.log, userId: request.user!.id, userHandle: request.user!.handle, tokenId: null, authKind: "session", tokenScope: null });

    const createWith = async (request: FastifyRequest, reply: FastifyReply, okStatus: number, run: (input: { ctx: McpToolCtx; title: string; place: NotePlace }) => Promise<CreateChatNoteOutcome>): Promise<FastifyReply> => {
      const parsed = createBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const title = normalizeConversationTitle(parsed.data.title);
      if (title === null) return sendError(reply, 400, "invalid_body", INVALID_TITLE_MESSAGE);
      const out = await run({ ctx: ctxOf(request), title, place: { groupId: parsed.data.group_id?.toLowerCase() ?? null, folderId: parsed.data.folder_id ?? null } });
      return out.ok ? reply.code(okStatus).send(out.created) : refuse(reply, out);
    };

    app.post("/api/ai/chat/notes/:id/create", { preHandler: app.authenticate }, async (request, reply) => {
      const draftId = idOf(request);
      if (draftId === null) return refuse(reply, DRAFT_NOT_FOUND);
      return createWith(request, reply, 200, input => createFromDraft(deps, { ...input, draftId, automatic: false }));
    });

    app.post("/api/ai/chat/messages/:id/note", { preHandler: app.authenticate }, async (request, reply) => {
      const messageId = idOf(request);
      if (messageId === null) return refuse(reply, ANSWER_NOT_FOUND);
      return createWith(request, reply, 201, input => saveAnswerAsNote(deps, { ...input, messageId }));
    });

    app.patch("/api/ai/chat/notes/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const draftId = idOf(request);
      if (draftId === null) return refuse(reply, DRAFT_NOT_FOUND);
      const parsed = stateBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return sendError(reply, 429, "too_many_requests", "Too many requests. Wait a moment and try again.");
      const draft = await findOwnDraft(deps.db, userId, draftId);
      if (draft === null) return refuse(reply, DRAFT_NOT_FOUND);
      // No await between this look and sending the update.
      if (deps.creating.has(draftId)) return refuse(reply, DRAFT_BUSY);
      const changed = await deps.db.update(aiChatNotes).set({ state: parsed.data.state }).where(and(eq(aiChatNotes.id, draftId), ne(aiChatNotes.state, "created"))).returning({ id: aiChatNotes.id });
      const note = (await loadChatNotes(deps.db, userId, [draft.messageId], deps.creating)).get(draft.messageId);
      if (note === undefined) return refuse(reply, DRAFT_NOT_FOUND);
      if (changed.length === 0) return sendError(reply, 409, "conflict", ALREADY_CREATED_MESSAGE);
      return note;
    });
  };
}

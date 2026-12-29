import type { FastifyInstance, FastifyReply } from "fastify";
import { and, asc, count, eq, exists, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AI_CHAT_SSE_EVENTS,
  canonicalNotePath,
  CHAT_WRITE_MODES,
  SITE_LIMITS,
  type ChatConversationDto,
  type ChatConversationsDeleteResultDto,
  type ChatConversationSummaryDto,
  type ChatConversationUpdateDto,
  type ChatEndCode,
  type ChatMessageDto,
  type ChatMessageStatus,
  type ChatNoteDto,
  type ChatNoteEditsDto,
  type ChatNoteReason,
  type ChatStatusDto,
  type ChatToolDisplay,
  type ChatUsageDto,
  type NoteReferenceDto,
} from "@knotebook/shared";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { aiChatNotes, aiConversationReferences, aiConversations, aiMessages, siteSettings, spaceItems, users } from "../db/schema.js";
import { foreignKeyViolationConstraint, isLockTimeout } from "../db/pg-errors.js";
import { loadAiSnapshot, resolveChatModel } from "../ai/resolve.js";
import type { AiRuntime } from "../ai/runtime.js";
import type { ChatWireMessage } from "../ai/upstream.js";
import { aroundQuestion, buildStep0Block, step0UserMessage, storedTurnEdits, type OpenNote, type SeqTurn, type Step0Block } from "../ai/chat/context.js";
import { chatBudget } from "../ai/chat/budget.js";
import { loadSummary } from "../ai/chat/condense.js";
import { createChatToolExecutor } from "../ai/chat/executor.js";
import type { FileRead } from "../ai/chat/file-reads.js";
import { createSseKeepAlive } from "../ai/chat/keep-alive.js";
import { chatQuestionLimits } from "../ai/chat/limits.js";
import { condenseConversation, createChatRoom } from "../ai/chat/make-room.js";
import { chatFixedChars, createChatMeter, referencesRoom, type ChatFixedText } from "../ai/chat/meter.js";
import { normalizeConversationTitle, TITLE_MAX } from "../ai/chat/title.js";
import { toolCheckFingerprint } from "../ai/chat/tool-check.js";
import { runChatLoop, type ChatEndingTool, type ChatLoopResult, type ChatToolExecutor } from "../ai/chat/loop.js";
import { createFromDraft, type CreatingNotes } from "../ai/chat/notes/create.js";
import { withCheckedNoteLinks } from "../ai/chat/notes/links.js";
import { loadAskedPlace } from "../ai/chat/notes/place.js";
import { loadChatPreferences, planChatNote, type ChatNotePlan } from "../ai/chat/notes/plan.js";
import { createNoteTool } from "../ai/chat/notes/tool.js";
import { loadChatNotes } from "../ai/chat/notes/view.js";
import { ReadFingerprints } from "../ai/chat/read-fingerprints.js";
import { createChatRecorder } from "../ai/chat/record.js";
import { chatRecordDto, loadChatReadLookup } from "../ai/chat/record-view.js";
import type { RunningChatQuestions } from "../ai/chat/running.js";
import { chatScopeOf, chatToolNames, listedKinds } from "../ai/chat/scope.js";
import { readStoredUsage, type StoredUsage } from "../ai/chat/stored-usage.js";
import { buildChatStrings, closingMessage } from "../ai/chat/strings.js";
import { buildChatTools } from "../ai/chat/tools.js";
import { carriedRatio, chatSummaryDto, conversationUsage, newestUsage, omittedMessages, type MessageUsage } from "../ai/chat/usage-view.js";
import { addConversationReferencesInTx, createAiConversationInTx, insertAssistantMessageInTx, insertUserMessageInTx } from "../ai/chat/tx/conversations.js";
import { noteEditPlanner, planChatEdits } from "../ai/edits/plan.js";
import { applySuggestions, type ApplyingEdits } from "../ai/edits/service.js";
import { EDIT_NOTES_MAX, EDIT_PLACES_MAX, editNotesTool } from "../ai/edits/tool.js";
import type { NoteSuggestions } from "../ai/edits/types.js";
import { loadChatEdits } from "../ai/edits/view.js";
import { withTextStates, type FileTextStates } from "../extraction/text-state.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { fetchErrorSummary, urlHasCredentials } from "../lib/fetch-error-summary.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import { safeTarget } from "../lib/safe-target.js";
import { truncateCodeUnits } from "../mcp/limits.js";
import { buildMcpToolCtx } from "../mcp/session-ctx.js";
import { referenceForModel } from "../mcp/tools/list-note-references.js";
import { visibleNoteTargets } from "../notes/editing/candidates.js";
import { accessQuery, noteAccessFromRow, UUID_RE } from "../notes/service.js";
import { REFERENCE_NOT_FOUND_MESSAGE, REFERENCE_NOTE_NOT_FOUND_MESSAGE, REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE } from "../references/messages.js";
import { hasUnstorableChar } from "../oauth/storable.js";
import type { SiteLimits } from "../site-limits/store.js";
import { chatModelOr503 } from "./ai-chat-model.js";
import type { McpRouteDeps } from "./mcp.js";

export interface AiChatRouteDeps {
  db: Db;
  config: AppConfig;
  runtime: AiRuntime;
  siteLimits: SiteLimits;
  /** The same object the MCP route gets, so chat reads share its limiter instances, write service, presence and hooks. */
  mcp: McpRouteDeps;
  publicOrigin: string;
  limiters: { aiChat: FixedWindowLimiter; edit: FixedWindowLimiter; chatAutoNote: FixedWindowLimiter; chatAutoEdit: FixedWindowLimiter };
  /** Shared with the routes that create notes from drafts. */
  creatingNotes: CreatingNotes;
  /** Shared with the routes that apply, drop and list suggestions. */
  applyingEdits: ApplyingEdits;
  /** Holds the conversations being answered; a revoked account or session stops its running questions there. */
  running: RunningChatQuestions;
  fileTextStates: FileTextStates;
  /** Milliseconds; test-only. */
  keepAliveMs?: number;
  /** Test-only: runs before each tool call, outside the executor's own catch, so a throw ends the question as `internal`. */
  chatExecutorTestHook?: (name: string) => void | Promise<void>;
  chatKeepAliveTestHook?: (e: "write" | "stop") => void;
  /** Test-only: awaited after the conversation lookup and before the checks that take the conversation. */
  chatBeforeTakeTestHook?: () => Promise<void>;
}

const writeMode = z.enum(CHAT_WRITE_MODES);
const writeChoice = z.enum(["ask", "auto"]);
// Without `write_mode`, as an older page sends it, the model can't write a note: that page has no way to show one. The same goes for `edits` and
// changes to notes; `note_id`, the note open beside the conversation, counts only with it.
const questionBody = z
  .object({ conversation_id: z.string().uuid(), question: z.string(), references_only: z.boolean().optional(), write_mode: writeMode.optional(), edits: z.literal(true).optional(), note_id: z.string().uuid().optional() })
  .strict();

const NO_ROUTE_MESSAGE = "No endpoint matches this method and path.";
const CONVERSATION_NOT_FOUND_MESSAGE = "No conversation with that id.";
const TOO_MANY_REQUESTS_MESSAGE = "Too many requests. Wait a moment and try again.";
const SERVER_BUSY_MESSAGE = "The server is busy. Try again in a moment.";
const CONVERSATION_LIMIT_MESSAGE = "You have the maximum number of conversations. Delete one before starting another.";
const REFERENCE_LIMIT_MESSAGE = "This conversation has the maximum number of references. Remove one before adding more.";
const BUSY_MESSAGE = "This conversation is still being answered. Wait for it to finish.";
const ANSWERING_LIMIT_MESSAGE = "You already have the most conversations being answered at once. Wait for one to finish, or stop one.";
// Name from the migration that creates the table; a user row deleted mid-request fails another key and stays a 500.
const CONVERSATION_REFERENCE_NOTE_FK = "ai_conversation_references_target_note_id_notes_id_fk";

const listQuery = z.object({ note: z.string().optional() }).strict();
const createBody = z.object({ note_id: z.string().uuid().optional(), references_only: z.boolean().optional(), write_mode: writeMode.optional() }).strict();
const updateBody = z
  .object({ title: z.string().optional(), references_only: z.boolean().optional(), write_mode: writeMode.optional() })
  .strict()
  .refine(b => Object.values(b).some(v => v !== undefined), "Give at least one of `title`, `references_only` and `write_mode`.");
const preferencesBody = z
  .object({ references_only_by_default: z.boolean().optional(), write_mode: writeMode.optional(), new_own_note: writeChoice.optional(), new_group_note: writeChoice.optional(), edit_own_note: writeChoice.optional(), edit_shared_note: writeChoice.optional() })
  .strict()
  .refine(b => Object.values(b).some(v => v !== undefined), "Give at least one preference to change.");
const deleteBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(SITE_LIMITS.aiChatConversationsPerUser.max) }).strict();
const INVALID_TITLE_MESSAGE = `A title must be 1 to ${TITLE_MAX} characters after trimming, on one line, with no NUL or unpaired surrogate.`;
const referencesBody = z
  .object({
    targets: z
      .array(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.literal("note"), noteId: z.string().uuid() }).strict(),
          z.object({ kind: z.literal("item"), itemId: z.string().uuid() }).strict(),
        ]),
      )
      .min(1)
      .max(SITE_LIMITS.aiChatReferencesPerConversation.max),
  })
  .strict();

/** `ids` come from the registry, so they are already the asker's own; the user filter keeps it so if that changes. */
async function answeringTitles(db: Db, userId: string, ids: readonly string[]): Promise<Array<{ id: string; title: string | null }>> {
  const rows = await db.select({ id: aiConversations.id, title: aiConversations.title }).from(aiConversations).where(and(eq(aiConversations.userId, userId), inArray(aiConversations.id, [...ids])));
  const titles = new Map(rows.map(r => [r.id, r.title]));
  return ids.map(id => ({ id, title: titles.get(id) ?? null }));
}

/** The same rows as the conversation list: one past its retention counts until the purge deletes it. */
async function hasConversations(db: Db, userId: string): Promise<boolean> {
  return (await db.select({ id: aiConversations.id }).from(aiConversations).where(eq(aiConversations.userId, userId)).limit(1)).length > 0;
}

async function chatEnabled(db: Db): Promise<boolean> {
  const [row] = await db.select({ enabled: siteSettings.aiChatEnabled }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
  return row?.enabled === true;
}

/** Callers have checked that the conversation is the asker's. Notes are filtered by what the asker can read now: an unreadable note keeps only its reference id. */
async function conversationReferences(db: Db, userId: string, conversationId: string): Promise<NoteReferenceDto[]> {
  const rows = await db
    .select({
      id: aiConversationReferences.id, noteId: aiConversationReferences.targetNoteId,
      itemId: spaceItems.id, itemKind: spaceItems.kind, fileName: spaceItems.fileName, mime: spaceItems.mime, size: spaceItems.size, url: spaceItems.url, title: spaceItems.title,
    })
    .from(aiConversationReferences)
    .leftJoin(spaceItems, eq(spaceItems.id, aiConversationReferences.targetItemId))
    .where(eq(aiConversationReferences.conversationId, conversationId))
    .orderBy(asc(aiConversationReferences.addedAt), asc(aiConversationReferences.id));
  const visible = new Map((await visibleNoteTargets(db, userId, rows.flatMap(r => (r.noteId === null ? [] : [r.noteId])))).map(t => [t.id, t]));
  const listed = rows.map((r): NoteReferenceDto => {
    if (r.noteId !== null) {
      const t = visible.get(r.noteId);
      return t === undefined
        ? { id: r.id, kind: "note", accessible: false }
        : { id: r.id, kind: "note", accessible: true, noteId: t.id, title: t.title, path: canonicalNotePath(t) };
    }
    // Only items of the asker's personal library are accepted, and a personal item never moves to another space; a deleted item takes this row with it (FK cascade).
    if (r.itemKind === "link") return { id: r.id, kind: "link", accessible: true, itemId: r.itemId!, url: r.url!, title: r.title };
    return { id: r.id, kind: "file", accessible: true, itemId: r.itemId!, fileName: r.fileName, mime: r.mime!, size: r.size! };
  });
  return (["note", "file", "link"] as const).flatMap(kind => listed.filter(r => r.kind === kind));
}

export function aiChatRoutes(deps: AiChatRouteDeps) {
  // `${userId}:${id}` of conversations a delete has accepted and not finished: a question for one is refused, so it can't start between the check and the delete.
  const deleting = new Set<string>();
  return async function register(app: FastifyInstance): Promise<void> {
    // Reading sections needs both; without editing, readNoteSection would throw only after authorizeNoteRead charged contentRead.
    const canRead = deps.mcp.collab !== undefined && deps.mcp.editing !== undefined;

    app.get("/api/ai/chat/status", { preHandler: app.authenticate }, async (request): Promise<ChatStatusDto> => {
      const questionMaxChars = deps.siteLimits.get("aiChatQuestionChars");
      const answeringMax = deps.siteLimits.get("aiChatAnsweringPerUser");
      const enabled = await chatEnabled(deps.db);
      const own = await loadChatPreferences(deps.db, request.user!.id);
      const common = { questionMaxChars, answeringMax, ...(own.referencesOnly ? { referencesOnlyByDefault: true as const } : {}), writing: own.writing, edits: true as const };
      const cantAnswer = async (reason: NonNullable<ChatStatusDto["reason"]>): Promise<ChatStatusDto> => ({
        enabled, available: false, reason, ...common, ...(enabled ? { hasConversations: await hasConversations(deps.db, request.user!.id) } : {}),
      });
      if (!canRead) return cantAnswer("reading_unavailable");
      const resolved = resolveChatModel(await loadAiSnapshot(deps.db));
      return resolved.ok ? { enabled, available: true, ...common } : cantAnswer(resolved.reason);
    });

    app.patch("/api/ai/chat/preferences", { preHandler: app.authenticate }, async (request, reply) => {
      const parsed = preferencesBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
      const p = parsed.data;
      await deps.db
        .update(users)
        .set({
          chatReferencesOnly: p.references_only_by_default, chatWriteMode: p.write_mode,
          chatNewOwnNote: p.new_own_note, chatNewGroupNote: p.new_group_note, chatEditOwnNote: p.edit_own_note, chatEditSharedNote: p.edit_shared_note,
        })
        .where(eq(users.id, userId));
      const own = await loadChatPreferences(deps.db, userId);
      return { referencesOnlyByDefault: own.referencesOnly, writing: own.writing };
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

      // Before the question is stored, so a key that can't be decrypted leaves no question without an answer.
      const inUse = await chatModelOr503(deps, reply);
      if (inUse === null) return reply;
      const { model, provider, upstream } = inUse;

      const user = request.user!;
      const userId = user.id;
      const conversationId = parsed.data.conversation_id.toLowerCase();
      const [conversation] = await deps.db
        .select({ title: aiConversations.title })
        .from(aiConversations)
        .where(and(eq(aiConversations.id, conversationId), eq(aiConversations.userId, userId)))
        .limit(1);
      if (conversation === undefined) return sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
      await deps.chatBeforeTakeTestHook?.();

      // No await from here to the take: a question either takes the conversation or sees it taken, and a delete either sees it taken or sets `deleting` first.
      if (deps.running.isAnswering(userId, conversationId)) return sendError(reply, 409, "chat_busy", BUSY_MESSAGE);
      if (deleting.has(`${userId}:${conversationId}`)) return sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
      const clientGone = new AbortController();
      // Taken with the stop, so a revocation while the question is stored stops it before its first step.
      const slot = deps.running.take(userId, request.sessionId!, conversationId, deps.siteLimits.get("aiChatAnsweringPerUser"), () => clientGone.abort());
      if (slot.kind === "busy") return sendError(reply, 409, "chat_busy", BUSY_MESSAGE);
      if (slot.kind === "limit") return reply.code(409).send({ error: { code: "chat_answering_limit", message: ANSWERING_LIMIT_MESSAGE, answering: await answeringTitles(deps.db, userId, slot.answering) } });
      try {
        // Counted while holding the conversation, so no other question of it can add messages between this count and the insert.
        const [messages] = await deps.db.select({ n: count() }).from(aiMessages).where(eq(aiMessages.conversationId, conversationId));
        // This question adds two messages: the question and its answer.
        if (messages!.n >= deps.siteLimits.get("aiChatMessagesPerConversation") - 1) {
          return sendError(reply, 409, "conversation_full", "This conversation can't take more questions. Start a new conversation.");
        }
        if (!deps.limiters.aiChat.consume(userId)) {
          return sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
        }
        const text = question;
        const title = truncateCodeUnits(question, TITLE_MAX).text;
        let stored: { id: string; referencesOnly: boolean };
        try {
          stored = await deps.db.transaction(tx => insertUserMessageInTx(tx, { conversationId, text, title }));
        } catch (err) {
          // Deleted from another tab, or by retention, after the lookup above.
          if (errorSummaryFields(err).code === "23503") return sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
          throw err;
        }
        const userMessageId = stored.id;
        // Settled here for the whole question: a switch pressed from now on counts from the next one.
        const limited = parsed.data.references_only ?? stored.referencesOnly;
        const mode = parsed.data.write_mode;
        const showsEdits = parsed.data.edits === true;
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
        // The response's 'close', not the request's: see routes/ai.ts.
        const onClose = (): void => {
          stopKeepAlive();
          clientGone.abort();
        };
        raw.on("close", onClose);
        if (raw.destroyed) onClose();

        // Set before the first try, so a throw after a failed save neither stores a second answer nor sends a second end.
        let answerTried = false;
        // A limited question whose references hold nothing to read; stored with the answer, also when an internal error ends it.
        let withoutReferences = false;
        // The draft this question has put into `creatingNotes` and must take out again; createFromDraft does so for the one it is given.
        let heldDraft: string | null = null;
        // The same for the suggestions put into `applyingEdits`; applySuggestions takes out those it is given.
        let heldEdits: string[] = [];
        const release = (): void => {
          if (heldDraft !== null) deps.creatingNotes.delete(heldDraft);
          heldDraft = null;
          for (const id of heldEdits) deps.applyingEdits.delete(id);
          heldEdits = [];
        };
        const recorder = createChatRecorder();
        const sendTool = (step: number, display: ChatToolDisplay, fileId?: string, fileRead?: FileRead): void => {
          recorder.read(step, display, fileId, fileRead);
          send(AI_CHAT_SSE_EVENTS.tool, { step, display });
        };
        const saveAnswer = async (a: { conversationId: string; text: string; status: ChatMessageStatus; code: ChatEndCode | null; sourceNoteIds: readonly string[]; usage: StoredUsage | null; note: ChatNotePlan["draft"] | null; edits: readonly NoteSuggestions[] }): Promise<string | null> => {
          answerTried = true;
          const readRecord = recorder.finish(a.text);
          try {
            return await deps.db.transaction(tx => insertAssistantMessageInTx(tx, { ...a, userId, withoutReferences, readRecord, applying: deps.applyingEdits }));
          } catch (err) {
            request.log.error({ userId, conversationId, ...errorSummaryFields(err) }, "AI chat answer could not be saved");
            return null;
          }
        };
        try {
          send(AI_CHAT_SSE_EVENTS.conversation, { id: conversationId, title: conversation.title ?? title, userMessageId });

          const rows = await deps.db
            .select({ id: aiMessages.id, seq: aiMessages.seq, role: aiMessages.role, text: aiMessages.text, usage: aiMessages.usage, note: { title: aiChatNotes.title, markdown: aiChatNotes.markdown, state: aiChatNotes.state, noteId: aiChatNotes.noteId } })
            .from(aiMessages)
            .leftJoin(aiChatNotes, eq(aiChatNotes.messageId, aiMessages.id))
            .where(and(eq(aiMessages.conversationId, conversationId), ne(aiMessages.id, userMessageId)))
            .orderBy(asc(aiMessages.seq));
          // Loaded also for a page that isn't told about them: which answers count as answers must not depend on the page.
          const earlierEdits = await loadChatEdits(deps.db, userId, rows.flatMap(r => (r.role === "assistant" ? [r.id] : [])), deps.applyingEdits);
          const turns = rows.map(({ id, seq, role, text, usage, note }): SeqTurn & MessageUsage => {
            const edits = earlierEdits.get(id)?.map(storedTurnEdits);
            return { seq, role: role as SeqTurn["role"], text, usage: readStoredUsage(usage), ...(note !== null ? { note } : {}), ...(edits !== undefined ? { edits, editsUntold: !showsEdits } : {}) };
          });

          // Built per question from the session: never cached across questions or people.
          const ctx = buildMcpToolCtx(app, deps.mcp, deps.publicOrigin, { log: request.log, userId, userHandle: user.handle, tokenId: null, authKind: "session", tokenScope: null });
          // From the context, not config, so the tools offered always match what the context can read.
          const hasExtractor = ctx.attachmentText !== null;

          const refs = await conversationReferences(deps.db, userId, conversationId);
          const readable = refs.filter(r => r.accessible).map(referenceForModel);
          const inaccessible = refs.length - readable.length;
          // Taken from the same rows as the list the model gets, and fixed until the answer ends.
          const listed = chatScopeOf(refs);
          const scope = limited ? listed : null;
          const kinds = listedKinds(listed, hasExtractor);
          withoutReferences = scope !== null && chatToolNames({ hasExtractor, scope }).length === 0;
          const stringScope = scope === null ? "all" : withoutReferences ? "nothing" : "limited";
          // One the person can't read now is treated as if it hadn't been sent.
          const [open] = showsEdits && parsed.data.note_id !== undefined ? await visibleNoteTargets(deps.db, userId, [parsed.data.note_id]) : [];
          const openNote: OpenNote | null = open === undefined ? null : { id: open.id, title: open.title, outsideReferences: scope !== null && !scope.noteIds.has(open.id) };

          // conversationId was loaded above by id and asker; reading a file of its references relies on that and doesn't compare user_id.
          const readFingerprints = new ReadFingerprints();
          const tools = createChatToolExecutor({ ctx, limits: q.tools, hasExtractor, conversationId, scope, itemIds: listed.itemIds, readFingerprints });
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

          // With nothing to read the model has no tools at all; its answer can still be saved as a note.
          const createNote = mode !== undefined && !withoutReferences && ctx.writes.available;
          const editNotes = createNote && showsEdits && (scope === null || kinds.notes);
          const told = { hasExtractor, scope: stringScope, listed: kinds, createNote, editNotes } as const;
          const endingTools: ChatEndingTool[] = [
            ...(createNote ? [createNoteTool({ ctx, maxChars: q.loop.stepTextChars, checkLinks: (text, use) => withCheckedNoteLinks(deps.db, userId, text, ctx.publicOrigin, use), groupFor: async name => (await loadAskedPlace(deps.db, userId, name, question)).groupId })] : []),
            ...(editNotes ? [editNotesTool({ ctx, scope, readFingerprints, maxNotes: EDIT_NOTES_MAX, maxPlaces: EDIT_PLACES_MAX, maxChars: q.loop.stepTextChars, plan: noteEditPlanner(ctx) })] : []),
          ];
          const fixed: ChatFixedText = { system: buildChatStrings(told).system, tools: buildChatTools(q.tools, { hasExtractor, scope }), endingTools: endingTools.map(t => t.def), closingMessage: closingMessage(told) };
          const around = aroundQuestion(refs.length > 0, openNote);
          const budget = chatBudget({ contextTokens: model.contextTokens, fixedChars: chatFixedChars(fixed, around), limits: { questionChars: questionMax, historyChars: q.historyChars, toolResultChars: q.toolResultChars } });
          const ratio = carriedRatio(turns, model.id);
          const summary = await loadSummary(deps.db, conversationId);
          const chargeRequest = () => deps.limiters.aiChat.consume(userId);
          const room = createChatRoom({
            budget,
            turns,
            summary,
            skipCondensing: newestUsage(turns)?.condenseFailed === true,
            condense: signal =>
              condenseConversation({
                db: deps.db, log: request.log, userId, conversationId, turns, earlier: summary, budget, upstream, maxBytes: q.loop.responseBytes, charge: chargeRequest, signal,
                onActivity: () => send(AI_CHAT_SSE_EVENTS.activity, { state: "condensing" }),
              }),
          });
          const listBeside = (sent: readonly ChatWireMessage[]): Step0Block | null => {
            const roomChars = referencesRoom({ budget, ratio, fixed, user: around + question, history: sent, toolResultChars: q.toolResultChars });
            return buildStep0Block(readable, inaccessible, { referencesListChars: q.referencesListChars, roomChars, limited: stringScope === "limited" && kinds.notes });
          };
          // How long the list may be depends on the history, so the history is fitted beside the longest it could be.
          const longest = listBeside([]);
          const history = await room.first(createChatMeter({ budget, ratio, fixed, user: step0UserMessage(longest, question, openNote), preloadedToolChars: longest?.chars ?? 0 }), longest?.chars ?? 0, clientGone.signal);
          const block = listBeside(history);
          if (block !== null) {
            const sentOf = (kind: NoteReferenceDto["kind"]) => block.sent.filter(r => r.kind === kind).length;
            sendTool(0, { kind: "conversation_references", notes: sentOf("note"), files: sentOf("file"), links: sentOf("link"), inaccessible, more: block.more });
          }
          if (withoutReferences) sendTool(0, { kind: "no_references" });

          const result: ChatLoopResult = await runChatLoop({
            upstream,
            system: fixed.system,
            history,
            user: step0UserMessage(block, question, openNote),
            preloadedToolChars: block?.chars ?? 0,
            tools: fixed.tools,
            endingTools,
            executor,
            limits: q.loop,
            signal: clientGone.signal,
            closingMessage: fixed.closingMessage,
            budget,
            ratio,
            modelId: model.id,
            streamOptions: { taken: deps.runtime.takesStreamOptions, key: toolCheckFingerprint(provider, model) },
            makeRoom: room.next,
            chargeStep: chargeRequest,
            emit: e => {
              if (e.type === "delta") {
                recorder.delta(e.step, e.text);
                send(AI_CHAT_SSE_EVENTS.delta, { step: e.step, text: e.text });
              } else if (e.type === "tool") sendTool(e.step, e.display, e.fileId, e.fileRead);
              else send(AI_CHAT_SSE_EVENTS.activity, { state: e.state });
            },
          });

          const plan =
            result.ending?.kind !== "note" || mode === undefined
              ? null
              : await planChatNote(
                  { db: deps.db, limiter: deps.limiters.chatAutoNote, log: request.log },
                  { userId, conversationId, note: result.ending.note, mode, question, ownSourceIds: result.sourceNoteIds, signal: clientGone.signal },
                );
          if (plan?.create) {
            // Before the draft is stored, so nobody reads one that is about to be created as an ordinary draft.
            heldDraft = plan.draft.id;
            deps.creatingNotes.add(heldDraft);
          }
          const suggestions =
            result.ending?.kind !== "edits" || mode === undefined
              ? []
              : await planChatEdits(
                  { db: deps.db, limiter: deps.limiters.chatAutoEdit, log: request.log },
                  { userId, conversationId, notes: result.ending.notes, mode, question, openNoteId: openNote?.id ?? null, referenceNoteIds: listed.noteIds, signal: clientGone.signal },
                );
          // Before they are stored, so nobody is shown a suggestion that is about to be written.
          heldEdits = suggestions.flatMap(n => (n.automatic ? n.places.map(p => p.id) : []));
          for (const id of heldEdits) deps.applyingEdits.add(id);

          const answer = {
            conversationId,
            // Postgres text can't hold U+0000; the rest is kept exactly as the model wrote it and is never rendered here.
            text: result.answer.replaceAll("\u0000", ""),
            status: result.status,
            code: result.code ?? null,
            sourceNoteIds: result.sourceNoteIds,
            // Checked as when read, so that one the database would refuse doesn't cost the answer.
            usage: result.usage === null ? null : readStoredUsage({ ...result.usage, ...room.usage() }),
            note: plan?.draft ?? null,
            edits: suggestions,
          };
          const messageId = await saveAnswer(answer);
          let noteState: "draft" | "created" | null = null;
          let noteReason: ChatNoteReason | null = null;
          let note: ChatNoteDto | undefined;
          if (plan !== null && messageId !== null) {
            noteState = "draft";
            noteReason = plan.draft.reason;
            if (plan.create && !clientGone.signal.aborted) {
              const { id: draftId, title: noteTitle, groupId } = plan.draft;
              send(AI_CHAT_SSE_EVENTS.activity, { state: "preparing", title: noteTitle });
              heldDraft = null;
              const made = await createFromDraft({ db: deps.db, creating: deps.creatingNotes }, { ctx, draftId, title: noteTitle, place: { groupId, folderId: null }, automatic: true });
              if (made.ok) noteState = "created";
              else noteReason = "failed";
            }
            release();
            try {
              note = (await loadChatNotes(deps.db, userId, [messageId], deps.creatingNotes)).get(messageId);
            } catch (err) {
              // Everything is stored, so the question ends well; reading the conversation again shows the note.
              request.log.error({ userId, conversationId, ...errorSummaryFields(err) }, "AI chat note could not be read back");
            }
          }
          let edits: ChatNoteEditsDto[] | undefined;
          let written = 0;
          if (suggestions.length > 0 && messageId !== null) {
            const automatic = heldEdits;
            heldEdits = [];
            try {
              if (automatic.length > 0) {
                const results = await applySuggestions({ db: deps.db, applying: deps.applyingEdits }, { ctx, ids: automatic, automatic: true, signal: clientGone.signal });
                written = results.filter(r => r.ok).length;
              }
              edits = (await loadChatEdits(deps.db, userId, [messageId], deps.applyingEdits)).get(messageId);
            } catch (err) {
              // As for a note: reading the conversation again shows what became of them.
              request.log.error({ userId, conversationId, ...errorSummaryFields(err) }, "AI chat changes could not be applied or read back");
            }
          }
          let usage: ChatUsageDto | undefined;
          if (messageId !== null) {
            const askedSeq = (turns.at(-1)?.seq ?? 0) + 1;
            const all: MessageUsage[] = [
              ...turns,
              { seq: askedSeq, role: "user", text, usage: null },
              { seq: askedSeq + 1, role: "assistant", text: answer.text, usage: answer.usage, ...(plan !== null ? { note: plan.draft } : {}), edits: suggestions },
            ];
            try {
              // Read again: a condensing that was stopped may have stored part of its work.
              usage = conversationUsage(all, await loadSummary(deps.db, conversationId));
            } catch (err) {
              request.log.error({ userId, conversationId, ...errorSummaryFields(err) }, "AI chat usage could not be read back");
            }
          }
          if (messageId === null) send(AI_CHAT_SSE_EVENTS.end, { messageId: null, status: "error", code: "save_failed" });
          else send(AI_CHAT_SSE_EVENTS.end, { messageId, status: result.status, ...(result.code ? { code: result.code } : {}), ...(note !== undefined ? { note } : {}), ...(edits !== undefined ? { edits } : {}), ...(usage !== undefined ? { usage } : {}) });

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
          request.log.info({ userId, conversationId, aiModelId: model.id, providerId: provider.id, steps: result.steps, toolCounts: result.toolCounts, toolChars: result.toolChars, condensed: room.condensed(), end: messageId === null ? "save_failed" : (result.code ?? "complete"), note: noteState, noteReason, editedNotes: suggestions.length, editPlaces: suggestions.reduce((n, s) => n + s.places.length, 0), editsWritten: written, ms: Date.now() - started, ...upstreamFields }, "AI chat question");
          if (result.code === "internal") {
            // Only the summary: the message of a non-database error can carry note text or query parameters.
            request.log.error({ userId, conversationId, end: "internal", ...errorSummaryFields(result.internalError) }, "AI chat question ended with an internal error");
          }
        } catch (err) {
          request.log.error({ userId, conversationId, end: "internal", ...errorSummaryFields(err) }, "AI chat question ended with an internal error");
          if (!answerTried) {
            const messageId = await saveAnswer({ conversationId, text: "", status: "error", code: "internal", sourceNoteIds: [], usage: null, note: null, edits: [] });
            send(AI_CHAT_SSE_EVENTS.end, messageId === null ? { messageId: null, status: "error", code: "save_failed" } : { messageId, status: "error", code: "internal" });
            request.log.info({ conversationId, userId, aiModelId: model.id, providerId: provider.id, end: messageId === null ? "save_failed" : "internal", ms: Date.now() - started }, "AI chat question");
          }
        } finally {
          release();
          stopKeepAlive();
          clientGone.abort();
          if (!raw.writableEnded) raw.end();
        }
      } finally {
        slot.release();
      }
    });

    const notFound = (reply: FastifyReply): FastifyReply => sendError(reply, 404, "not_found", CONVERSATION_NOT_FOUND_MESSAGE);
    const tooManyRequests = (reply: FastifyReply): FastifyReply => sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
    /** Lowercased, or null for anything that isn't a UUID: those answer 404 like a missing id. */
    const idParam = (raw: string): string | null => (UUID_RE.test(raw) ? raw.toLowerCase() : null);

    app.get("/api/ai/chat/conversations", { preHandler: app.authenticate }, async (request, reply) => {
      const query = listQuery.safeParse(request.query ?? {});
      if (!query.success) return sendError(reply, 400, "invalid_body", "Invalid query parameters.");
      const userId = request.user!.id;
      let noteId: string | null = null;
      if (query.data.note !== undefined) {
        noteId = idParam(query.data.note);
        if (noteId === null || noteAccessFromRow((await accessQuery(deps.db, userId, noteId))[0], userId).role === "none") {
          return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
        }
      }
      const referencesNote = (id: string) =>
        exists(
          deps.db
            .select({ one: sql`1` })
            .from(aiConversationReferences)
            .where(and(eq(aiConversationReferences.conversationId, aiConversations.id), eq(aiConversationReferences.targetNoteId, id))),
        );
      const rows = await deps.db
        .select({ id: aiConversations.id, title: aiConversations.title, updatedAt: aiConversations.updatedAt, unread: aiConversations.unread })
        .from(aiConversations)
        .where(noteId === null ? eq(aiConversations.userId, userId) : and(eq(aiConversations.userId, userId), referencesNote(noteId)))
        // Same expression as ai_conversations_user_updated_idx, so the list reads the index in order.
        .orderBy(sql`${aiConversations.updatedAt} desc nulls last`, asc(aiConversations.id))
        .limit(deps.siteLimits.get("aiChatConversationsPerUser"));
      const conversations: ChatConversationSummaryDto[] = rows.map(r => ({ id: r.id, title: r.title, updatedAt: r.updatedAt.toISOString(), unread: r.unread }));
      return { conversations };
    });

    const readBody = z.object({ message_id: z.string().uuid() }).strict();
    app.post("/api/ai/chat/conversations/:id/read", { preHandler: app.authenticate }, async (request, reply) => {
      const id = idParam((request.params as { id: string }).id);
      if (id === null) return notFound(reply);
      const parsed = readBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const userId = request.user!.id;
      const messageId = parsed.data.message_id.toLowerCase();
      // Safe under READ COMMITTED only because a conversation answers one question at a time and asking clears unread in its own commit: an answer's UPDATE
      // always starts from false, so `unread` drops the row before any wait, and a recheck after waiting on the question sees false, though it runs the ai_messages subqueries on this statement's older snapshot.
      const cleared = await deps.db
        .update(aiConversations)
        .set({ unread: false })
        .where(
          and(
            eq(aiConversations.id, id),
            eq(aiConversations.userId, userId),
            eq(aiConversations.unread, true),
            sql`exists (select 1 from ${aiMessages} m where m.id = ${messageId} and m.conversation_id = ${id})`,
            sql`not exists (select 1 from ${aiMessages} a where a.conversation_id = ${id} and a.role = 'assistant' and a.seq > (select m.seq from ${aiMessages} m where m.id = ${messageId}))`,
          ),
        )
        .returning({ id: aiConversations.id });
      if (cleared.length === 0) {
        const [own] = await deps.db.select({ id: aiConversations.id }).from(aiConversations).where(and(eq(aiConversations.userId, userId), eq(aiConversations.id, id))).limit(1);
        if (own === undefined) return notFound(reply);
      }
      return reply.code(204).send();
    });

    app.post("/api/ai/chat/conversations", { preHandler: app.authenticate }, async (request, reply) => {
      const parsed = createBody.safeParse(request.body ?? {});
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      if (!(await chatEnabled(deps.db))) return sendError(reply, 404, "not_found", NO_ROUTE_MESSAGE);
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return tooManyRequests(reply);
      const limit = deps.siteLimits.get("aiChatConversationsPerUser");
      const lockTimeoutMs = deps.mcp.storageLockTimeoutMs;
      const noteId = parsed.data.note_id?.toLowerCase() ?? null;
      let out;
      try {
        out = await deps.db.transaction(tx => createAiConversationInTx(tx, { userId, limit, lockTimeoutMs, noteId, referencesOnly: parsed.data.references_only, writeMode: parsed.data.write_mode }));
      } catch (err) {
        if (isLockTimeout(err)) return sendError(reply, 409, "server_busy", SERVER_BUSY_MESSAGE);
        // The note was deleted for good after the readable check; the conversation is rolled back with the reference.
        if (noteId !== null && foreignKeyViolationConstraint(err) === CONVERSATION_REFERENCE_NOTE_FK) return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
        throw err;
      }
      if (out.kind === "note_not_found") return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
      if (out.kind === "limit") return sendError(reply, 409, "conversation_limit", CONVERSATION_LIMIT_MESSAGE);
      return reply.code(201).send({ id: out.id });
    });

    app.get("/api/ai/chat/conversations/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const id = idParam((request.params as { id: string }).id);
      if (id === null) return notFound(reply);
      const userId = request.user!.id;
      const [conversation] = await deps.db.select({ id: aiConversations.id, title: aiConversations.title, referencesOnly: aiConversations.referencesOnly, writeMode: aiConversations.writeMode }).from(aiConversations).where(and(eq(aiConversations.id, id), eq(aiConversations.userId, userId))).limit(1);
      if (conversation === undefined) return notFound(reply);
      const rows = await deps.db
        .select({ id: aiMessages.id, seq: aiMessages.seq, role: aiMessages.role, text: aiMessages.text, status: aiMessages.status, code: aiMessages.code, createdAt: aiMessages.createdAt, sourceNoteIds: aiMessages.sourceNoteIds, withoutReferences: aiMessages.withoutReferences, readRecord: aiMessages.readRecord, usage: aiMessages.usage })
        .from(aiMessages)
        .where(eq(aiMessages.conversationId, id))
        .orderBy(asc(aiMessages.seq));
      // Re-checked on every read: a note shared earlier, now unshared, trashed or deleted, keeps only its count, and its reads lose its name.
      const lookup = await loadChatReadLookup(deps.db, userId, rows.flatMap(r => r.sourceNoteIds), rows.flatMap(r => r.readRecord ?? []));
      const answerIds = rows.flatMap(r => (r.role === "assistant" ? [r.id] : []));
      const chatNotes = await loadChatNotes(deps.db, userId, answerIds, deps.creatingNotes);
      const chatEdits = await loadChatEdits(deps.db, userId, answerIds, deps.applyingEdits);
      const summary = await loadSummary(deps.db, id);
      const usages = rows.map(r => ({ id: r.id, seq: r.seq, role: r.role, text: r.text, usage: readStoredUsage(r.usage), note: chatNotes.get(r.id), edits: chatEdits.get(r.id) }));
      const usage = conversationUsage(usages, summary);
      const omitted = omittedMessages(usages, summary);
      const summaryDto = summary === null ? undefined : chatSummaryDto(summary, rows, lookup);
      const messages: ChatMessageDto[] = rows.map((r, i) => {
        const readCut = usages[i]!.usage?.readCut;
        const note = chatNotes.get(r.id);
        const edits = chatEdits.get(r.id);
        const sources = r.sourceNoteIds.flatMap(noteId => {
          const title = lookup.notes.get(noteId)?.title;
          return title === undefined ? [] : [{ noteId, title }];
        });
        return {
          id: r.id,
          role: r.role as ChatMessageDto["role"],
          text: r.text,
          status: r.status as ChatMessageStatus,
          ...(r.code !== null ? { code: r.code as ChatEndCode } : {}),
          createdAt: r.createdAt.toISOString(),
          sources,
          unavailableSources: r.sourceNoteIds.length - sources.length,
          ...(r.withoutReferences ? { withoutReferences: true as const } : {}),
          ...(r.readRecord !== null ? { record: chatRecordDto(r.readRecord, lookup) } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(edits !== undefined ? { edits } : {}),
          ...(readCut !== undefined ? { readCut } : {}),
        };
      });
      return {
        id: conversation.id, title: conversation.title, referencesOnly: conversation.referencesOnly, writeMode: conversation.writeMode, messages,
        ...(usage !== undefined ? { usage } : {}),
        ...(summaryDto !== undefined ? { summary: summaryDto } : {}),
        ...(omitted !== undefined ? { omitted } : {}),
      } satisfies ChatConversationDto;
    });

    app.post("/api/ai/chat/conversations/delete", { preHandler: app.authenticate }, async (request, reply) => {
      const parsed = deleteBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return tooManyRequests(reply);
      const ids = [...new Set(parsed.data.ids.map(id => id.toLowerCase()))];
      // Decided with no await in between: a question either took its conversation before this point and is skipped, or sees `deleting` and is refused.
      const busy = new Set(ids.filter(id => deps.running.isAnswering(userId, id)));
      const candidates = ids.filter(id => !busy.has(id));
      const keys = candidates.map(id => `${userId}:${id}`);
      for (const key of keys) deleting.add(key);
      let removed: Set<string>;
      try {
        const rows = await deps.db.delete(aiConversations).where(and(eq(aiConversations.userId, userId), inArray(aiConversations.id, candidates))).returning({ id: aiConversations.id });
        removed = new Set(rows.map(r => r.id));
      } finally {
        for (const key of keys) deleting.delete(key);
      }
      return {
        deleted: ids.filter(id => removed.has(id)),
        skipped: ids.flatMap(id => (removed.has(id) ? [] : [{ id, reason: busy.has(id) ? ("chat_busy" as const) : ("not_found" as const) }])),
      } satisfies ChatConversationsDeleteResultDto;
    });

    app.patch("/api/ai/chat/conversations/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const id = idParam((request.params as { id: string }).id);
      if (id === null) return notFound(reply);
      const parsed = updateBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const title = parsed.data.title === undefined ? undefined : normalizeConversationTitle(parsed.data.title);
      if (title === null) return sendError(reply, 400, "invalid_body", INVALID_TITLE_MESSAGE);
      if (!(await chatEnabled(deps.db))) return sendError(reply, 404, "not_found", NO_ROUTE_MESSAGE);
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return tooManyRequests(reply);
      // No updated_at: none of these changes is activity, and retention and the list order go by it.
      const [updated] = await deps.db
        .update(aiConversations)
        .set({ title, referencesOnly: parsed.data.references_only, writeMode: parsed.data.write_mode })
        .where(and(eq(aiConversations.userId, userId), eq(aiConversations.id, id)))
        .returning({ id: aiConversations.id, title: aiConversations.title, referencesOnly: aiConversations.referencesOnly, writeMode: aiConversations.writeMode });
      if (updated === undefined) return notFound(reply);
      return updated satisfies ChatConversationUpdateDto;
    });

    app.delete("/api/ai/chat/conversations/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const id = idParam((request.params as { id: string }).id);
      if (id === null) return notFound(reply);
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return tooManyRequests(reply);
      // The registry is keyed by the asker, so another user's question never shows here.
      if (deps.running.isAnswering(userId, id)) return sendError(reply, 409, "chat_busy", BUSY_MESSAGE);
      const key = `${userId}:${id}`;
      deleting.add(key);
      let deleted: Array<{ id: string }>;
      try {
        deleted = await deps.db.delete(aiConversations).where(and(eq(aiConversations.userId, userId), eq(aiConversations.id, id))).returning({ id: aiConversations.id });
      } finally {
        deleting.delete(key);
      }
      if (deleted.length === 0) return notFound(reply);
      return reply.code(204).send();
    });

    app.get("/api/ai/chat/conversations/:id/references", { preHandler: app.authenticate }, async (request, reply) => {
      const id = idParam((request.params as { id: string }).id);
      if (id === null) return notFound(reply);
      const userId = request.user!.id;
      const [own] = await deps.db.select({ id: aiConversations.id }).from(aiConversations).where(and(eq(aiConversations.userId, userId), eq(aiConversations.id, id))).limit(1);
      if (own === undefined) return notFound(reply);
      return { references: await withTextStates(deps.fileTextStates, await conversationReferences(deps.db, userId, id)) };
    });

    app.post("/api/ai/chat/conversations/:id/references", { preHandler: app.authenticate }, async (request, reply) => {
      const conversationId = idParam((request.params as { id: string }).id);
      if (conversationId === null) return notFound(reply);
      const parsed = referencesBody.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      if (!(await chatEnabled(deps.db))) return sendError(reply, 404, "not_found", NO_ROUTE_MESSAGE);
      const userId = request.user!.id;
      if (!deps.limiters.edit.consume(userId)) return tooManyRequests(reply);
      const targets = parsed.data.targets;
      const noteIds = [...new Set(targets.flatMap(t => (t.kind === "note" ? [t.noteId.toLowerCase()] : [])))];
      const itemIds = [...new Set(targets.flatMap(t => (t.kind === "item" ? [t.itemId.toLowerCase()] : [])))];
      const limit = deps.siteLimits.get("aiChatReferencesPerConversation");
      let out;
      try {
        out = await deps.db.transaction(tx => addConversationReferencesInTx(tx, { userId, conversationId, noteIds, itemIds, limit }));
      } catch (err) {
        // Deleted for good after the check; nothing of the request was added.
        const fk = foreignKeyViolationConstraint(err);
        if (fk === CONVERSATION_REFERENCE_NOTE_FK) return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
        throw err;
      }
      if (out.kind === "conversation_not_found") return notFound(reply);
      if (out.kind === "note_not_found") return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
      if (out.kind === "item_not_found") return sendError(reply, 404, "not_found", REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE);
      if (out.kind === "limit") return sendError(reply, 409, "chat_reference_limit", REFERENCE_LIMIT_MESSAGE);
      // Read after the commit: unreadable rows come back as accessible:false, like GET.
      return { references: await withTextStates(deps.fileTextStates, await conversationReferences(deps.db, userId, conversationId)) };
    });

    app.delete("/api/ai/chat/conversations/:id/references/:referenceId", { preHandler: app.authenticate }, async (request, reply) => {
      const params = request.params as { id: string; referenceId: string };
      const id = idParam(params.id);
      const referenceId = idParam(params.referenceId);
      const userId = request.user!.id;
      const missing = (): FastifyReply => sendError(reply, 404, "not_found", REFERENCE_NOT_FOUND_MESSAGE);
      if (id === null || referenceId === null) return missing();
      if (!deps.limiters.edit.consume(userId)) return tooManyRequests(reply);
      const deleted = await deps.db
        .delete(aiConversationReferences)
        .where(
          and(
            eq(aiConversationReferences.id, referenceId),
            eq(aiConversationReferences.conversationId, id),
            inArray(aiConversationReferences.conversationId, deps.db.select({ id: aiConversations.id }).from(aiConversations).where(eq(aiConversations.userId, userId))),
          ),
        )
        .returning({ id: aiConversationReferences.id });
      if (deleted.length === 0) return missing();
      return reply.code(204).send();
    });
  };
}

/**
 * Session only, so every change made here is recorded as a person's (source `web`), except the file upload, which also takes a
 * `space_file_upload` transfer token and then records source `transfer` with the parent token. Reads count against `contentRead`,
 * writes against `edit`, uploads against `upload`; each limiter is consumed after the access check, so a 404 or 403 costs nothing.
 * The file upload preHandler order is the contract of `routes/uploads.ts`: authentication → token's note = path note → role → rate →
 * room → the reference limit → atomic token consumption; every refusal up to there comes before the body is read (closing the
 * connection) and leaves the token unused.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { MAX_NOTE_REFERENCES, MAX_REFERENCE_PREVIEW_NOTES, type AddLinkReferenceResultDto, type SpaceFileUploadResultDto } from "@knotebook/shared";
import { currentAgentLabel } from "../auth/agent-label.js";
import { consumeTransferToken } from "../auth/consume-transfer-token.js";
import type { UserGate } from "../auth/session.js";
import { createTransferAuth, TRANSFER_OTHER_NOTE_MESSAGE } from "../auth/transfer-auth.js";
import type { Db } from "../db/index.js";
import type { ExtractionService } from "../extraction/sweep.js";
import { withTextStates, type FileTextStates } from "../extraction/text-state.js";
import { GROUP_NOT_FOUND_MESSAGE } from "../groups/queries.js";
import type { GroupTestHook } from "../groups/test-hook.js";
import { drainWithCap } from "../http/drain.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { noNul } from "../notes/schemas.js";
import { resolveNoteAccess, UUID_RE } from "../notes/service.js";
import { libraryAccess } from "../references/access.js";
import { LIBRARY_ADD_FORBIDDEN_MESSAGE, previewReferenceCopies } from "../references/copy-preview.js";
import { parseLinkInput } from "../references/link-input.js";
import {
  INVALID_CURSOR_MESSAGE,
  REFERENCE_EDIT_FORBIDDEN_MESSAGE,
  REFERENCE_LIMIT_MESSAGE,
  REFERENCE_NOTE_NOT_FOUND_MESSAGE,
  SPACE_ITEM_NOT_FOUND_MESSAGE,
  TOO_MANY_READS_MESSAGE,
  TOO_MANY_REQUESTS_MESSAGE,
  TOO_MANY_WRITES_MESSAGE,
} from "../references/messages.js";
import {
  countNoteReferences,
  InvalidCursorError,
  listNoteReferences,
  listReferenceCandidates,
  listReferenceEvents,
  readNoteReferences,
  readSpaceItem,
  ReferenceNoteGoneError,
} from "../references/queries.js";
import { addLinkReference, addReferences, removeReference, type ReferenceServiceDeps } from "../references/service.js";
import { isActorTokenRevoked } from "../references/tx/events.js";
import type { ReferenceActor } from "../references/tx/write.js";
import type { SiteLimits } from "../site-limits/store.js";
import { insertNoteSpaceFileInTx } from "../space-items/tx/insert-file.js";
import { sendSpaceFileInsertFailure } from "../space-items/upload-failure.js";
import { spaceOfNote } from "../storage/space.js";
import { precheckQuotaDetail, precheckUploadRoom, receiveUploadPart, refuse } from "../uploads/receive.js";
import { deleteUploadFilesAnyName, uploadFilePath, uploadTempPath } from "../uploads/service.js";

export interface ReferencesRouteDeps {
  db: Db;
  siteLimits: SiteLimits;
  uploadsDir: string;
  storageLockTimeoutMs: number;
  gate: UserGate;
  limiters: { contentRead: FixedWindowLimiter; edit: FixedWindowLimiter; upload: FixedWindowLimiter; bearerMiss: FixedWindowLimiter };
  groupTestHook?: GroupTestHook;
  extraction?: Pick<ExtractionService, "kick">;
  fileTextStates: FileTextStates;
}

const MAX_TARGETS_PER_REQUEST = 50;
const CANDIDATE_LIMIT_MAX = 50;
const CANDIDATE_DEFAULT_LIMIT = 20;
const CANDIDATE_QUERY_MAX = 200;
const EVENTS_PAGE_SIZE = 50;

const addBodySchema = z
  .object({
    targets: z
      .array(z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("note"), noteId: z.string() }).strict(),
        z.object({ kind: z.literal("item"), itemId: z.string() }).strict(),
      ]))
      .min(1)
      .max(MAX_TARGETS_PER_REQUEST),
  })
  .strict();
const candidatesQuerySchema = z
  .object({
    q: z.string().max(CANDIDATE_QUERY_MAX).refine(noNul).optional(),
    limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(CANDIDATE_LIMIT_MAX)).optional(),
  })
  .strict();
const eventsQuerySchema = z.object({ cursor: z.string().optional() }).strict();
const previewBodySchema = z
  .object({
    noteIds: z.array(z.string().uuid()).min(1).max(MAX_REFERENCE_PREVIEW_NOTES),
    action: z.enum(["move", "copy"]),
    groupId: z.string().uuid().optional(),
  })
  .strict()
  .refine(b => b.action === "copy" || b.groupId !== undefined);

const INVALID_BODY = "Invalid request body.";
const INVALID_QUERY = "Invalid query parameters.";

const webActor = (userId: string): ReferenceActor => ({ userId, tokenId: null, agentLabel: null, source: "web" });

type NoteRole = "edit" | "read";

export function referencesRoutes(deps: ReferencesRouteDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    const service: ReferenceServiceDeps = { db: deps.db, storageLockTimeoutMs: deps.storageLockTimeoutMs, groupTestHook: deps.groupTestHook };
    const noteIdOf = (request: FastifyRequest) => (request.params as { id: string }).id.toLowerCase();

    /** Replies 404 and returns null when the note isn't readable. */
    async function noteRole(request: FastifyRequest, reply: FastifyReply): Promise<NoteRole | null> {
      const { id } = request.params as { id: string };
      const role = UUID_RE.test(id) ? (await resolveNoteAccess(deps.db, request.user!.id, id)).role : "none";
      if (role === "none") {
        sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
        return null;
      }
      return role === "viewer" ? "read" : "edit";
    }

    async function allowWrite(request: FastifyRequest, reply: FastifyReply): Promise<boolean> {
      const role = await noteRole(request, reply);
      if (role === null) return false;
      if (role === "read") {
        sendError(reply, 403, "forbidden", REFERENCE_EDIT_FORBIDDEN_MESSAGE);
        return false;
      }
      if (!deps.limiters.edit.consume(request.user!.id)) {
        sendError(reply, 429, "too_many_requests", TOO_MANY_WRITES_MESSAGE);
        return false;
      }
      return true;
    }

    function allowRead(request: FastifyRequest, reply: FastifyReply): boolean {
      if (deps.limiters.contentRead.consume(request.user!.id)) return true;
      sendError(reply, 429, "too_many_requests", TOO_MANY_READS_MESSAGE);
      return false;
    }

    function sendReadFailure(reply: FastifyReply, err: unknown): FastifyReply {
      if (err instanceof InvalidCursorError) return sendError(reply, 400, "invalid_body", INVALID_CURSOR_MESSAGE);
      if (err instanceof ReferenceNoteGoneError) return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
      throw err;
    }

    app.get("/api/notes/:id/references", { preHandler: app.authenticate }, async (request, reply) => {
      const role = await noteRole(request, reply);
      if (role === null || !allowRead(request, reply)) return reply;
      try {
        const body = await readNoteReferences(deps.db, request.user!.id, noteIdOf(request), role === "edit");
        return reply.send({ ...body, references: await withTextStates(deps.fileTextStates, body.references) });
      } catch (err) {
        return sendReadFailure(reply, err);
      }
    });

    app.post("/api/notes/:id/references", { preHandler: app.authenticate }, async (request, reply) => {
      if (!(await allowWrite(request, reply))) return reply;
      const body = addBodySchema.safeParse(request.body ?? {});
      if (!body.success) return sendError(reply, 400, "invalid_body", INVALID_BODY);
      const userId = request.user!.id;
      const noteId = noteIdOf(request);
      const out = await addReferences(service, { noteId, actor: webActor(userId), targets: body.data.targets });
      if (!out.ok) return sendError(reply, out.status, out.code, out.message);
      const wanted = [...out.value.added, ...out.value.alreadyPresent].map(r => r.referenceId);
      const byId = new Map((await listNoteReferences(deps.db, userId, noteId)).map(r => [r.id, r]));
      return reply.code(201).send({ references: wanted.flatMap(id => byId.get(id) ?? []) });
    });

    app.delete("/api/notes/:id/references/:refId", { preHandler: app.authenticate }, async (request, reply) => {
      if (!(await allowWrite(request, reply))) return reply;
      const { refId } = request.params as { refId: string };
      const out = await removeReference(service, { noteId: noteIdOf(request), referenceId: refId, actor: webActor(request.user!.id) });
      if (!out.ok) return sendError(reply, out.status, out.code, out.message);
      return reply.code(204).send();
    });

    app.post("/api/notes/:id/references/links", { preHandler: app.authenticate }, async (request, reply) => {
      if (!(await allowWrite(request, reply))) return reply;
      const link = parseLinkInput(request.body);
      if (!link.ok) return sendError(reply, 400, link.code, link.message);
      const out = await addLinkReference(service, { noteId: noteIdOf(request), url: link.url, title: link.title, actor: webActor(request.user!.id) });
      if (!out.ok) return sendError(reply, out.status, out.code, out.message);
      const item = await readSpaceItem(deps.db, request.user!.id, out.value.itemId);
      // Deleted from the library page between the commit and this read.
      if (item === null || item.kind !== "link") return sendError(reply, 404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
      const result: AddLinkReferenceResultDto = {
        reference: { id: out.value.referenceId, kind: "link", accessible: true, itemId: item.id, url: item.url, title: item.title },
        created: out.value.created,
        alreadyReferenced: out.value.alreadyReferenced,
      };
      return reply.code(out.value.alreadyReferenced ? 200 : 201).send(result);
    });

    // A group that isn't visible and one that doesn't exist answer alike, and nothing is read for notes the person can't read.
    app.post("/api/notes/reference-copy-preview", { preHandler: app.authenticate }, async (request, reply) => {
      const body = previewBodySchema.safeParse(request.body ?? {});
      if (!body.success) return sendError(reply, 400, "invalid_body", INVALID_BODY);
      const userId = request.user!.id;
      const target = body.data.groupId === undefined ? { kind: "user" as const, id: userId } : { kind: "group" as const, id: body.data.groupId.toLowerCase() };
      const access = await libraryAccess(deps.db, userId, target);
      if (access === "not_found") return sendError(reply, 404, "group_not_found", GROUP_NOT_FOUND_MESSAGE);
      if (access === "forbidden") return sendError(reply, 403, "forbidden", LIBRARY_ADD_FORBIDDEN_MESSAGE);
      if (!allowRead(request, reply)) return reply;
      return reply.send(await previewReferenceCopies(deps.db, { userId, noteIds: body.data.noteIds, action: body.data.action, target }));
    });

    const transferAuth = createTransferAuth({ db: deps.db, gate: deps.gate, authenticate: app.authenticate, limiters: { bearerMiss: deps.limiters.bearerMiss } });
    const fileAuth = transferAuth.require("space_file_upload");

    async function fileUploadGate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
      await fileAuth(request, reply);
      if (reply.sent) {
        drainWithCap(request);
        return;
      }
      const userId = request.user!.id;
      const { id } = request.params as { id: string };
      const transfer = request.transfer;
      // Before the role check, so a token used on another note can't tell whether that note exists.
      if (transfer !== undefined && transfer.noteId !== id.toLowerCase()) {
        sendError(refuse(reply), 403, "forbidden", TRANSFER_OTHER_NOTE_MESSAGE);
        return;
      }
      const access = await resolveNoteAccess(deps.db, userId, id);
      if (access.role === "none") {
        sendError(refuse(reply), 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
        return;
      }
      if (access.role === "viewer") {
        sendError(refuse(reply), 403, "forbidden", REFERENCE_EDIT_FORBIDDEN_MESSAGE);
        return;
      }
      if (!deps.limiters.upload.consume(userId)) {
        sendError(refuse(reply), 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
        return;
      }
      if (!(await precheckUploadRoom(deps.db, request, reply, spaceOfNote(access)))) return;
      // Lock-free; the transaction counts again under the note lock.
      if ((await countNoteReferences(deps.db, noteIdOf(request))) >= MAX_NOTE_REFERENCES) {
        sendError(refuse(reply), 409, "reference_limit_reached", REFERENCE_LIMIT_MESSAGE);
        return;
      }
      if (transfer !== undefined && !(await consumeTransferToken(deps.db, transfer.id))) {
        transferAuth.rejectInvalid(request, reply);
      }
    }

    async function actorOf(request: FastifyRequest): Promise<ReferenceActor> {
      const transfer = request.transfer;
      if (transfer === undefined) return webActor(request.user!.id);
      return { userId: request.user!.id, tokenId: transfer.parentTokenId, agentLabel: await currentAgentLabel(deps.db, transfer.parentTokenId), source: "transfer" };
    }

    app.post("/api/notes/:id/references/files", { preHandler: fileUploadGate }, async (request, reply) => {
      const noteId = noteIdOf(request);
      const userId = request.user!.id;
      const id = randomUUID();
      const tempPath = uploadTempPath(deps.uploadsDir, id);
      const finalPath = uploadFilePath(deps.uploadsDir, id);

      const received = await receiveUploadPart(request, { tempPath, siteLimits: deps.siteLimits, room: request.uploadRoom ?? null });
      if (!received.ok) {
        await deleteUploadFilesAnyName(deps.uploadsDir, [id], request.log);
        return received.reply(reply, { quotaDetail: () => precheckQuotaDetail(deps.db, request) });
      }
      let referenceId: string;
      try {
        // Inside the try: the temp file is already on disk, and the catch is what deletes it.
        const input = {
          id, noteId, actor: await actorOf(request), mime: received.mime, size: received.size, fileName: received.fileName,
          tempPath, finalPath, lockTimeoutMs: deps.storageLockTimeoutMs,
        };
        await deps.groupTestHook?.("upload-received", { noteId });
        ({ referenceId } = await deps.db.transaction(tx => insertNoteSpaceFileInTx(tx, input, deps.groupTestHook)));
      } catch (err) {
        // The rename may have run before a failed commit, so either name can be on disk.
        await deleteUploadFilesAnyName(deps.uploadsDir, [id], request.log);
        // The parent credential was revoked during the upload, which also deleted the transfer token: answer as for a revoked one.
        if (isActorTokenRevoked(err)) {
          transferAuth.rejectInvalid(request, reply);
          return reply;
        }
        const sent = await sendSpaceFileInsertFailure(deps.db, request, reply, err);
        if (sent !== null) return sent;
        throw err;
      }
      deps.extraction?.kick();
      const item = await readSpaceItem(deps.db, userId, id);
      if (item === null || item.kind !== "file") return sendError(reply, 404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
      const result: SpaceFileUploadResultDto = { item, reference: { id: referenceId } };
      return reply.code(201).send(result);
    });

    app.get("/api/notes/:id/references/candidates", { preHandler: app.authenticate }, async (request, reply) => {
      const role = await noteRole(request, reply);
      if (role === null) return reply;
      if (role === "read") return sendError(reply, 403, "forbidden", REFERENCE_EDIT_FORBIDDEN_MESSAGE);
      const query = candidatesQuerySchema.safeParse(request.query ?? {});
      if (!query.success) return sendError(reply, 400, "invalid_body", INVALID_QUERY);
      if (!allowRead(request, reply)) return reply;
      try {
        const notes = await listReferenceCandidates(deps.db, request.user!.id, noteIdOf(request), query.data.q ?? "", query.data.limit ?? CANDIDATE_DEFAULT_LIMIT);
        return reply.send({ notes });
      } catch (err) {
        return sendReadFailure(reply, err);
      }
    });

    app.get("/api/notes/:id/references/events", { preHandler: app.authenticate }, async (request, reply) => {
      if ((await noteRole(request, reply)) === null) return reply;
      const query = eventsQuerySchema.safeParse(request.query ?? {});
      if (!query.success) return sendError(reply, 400, "invalid_body", INVALID_QUERY);
      if (!allowRead(request, reply)) return reply;
      try {
        return reply.send(await listReferenceEvents(deps.db, request.user!.id, noteIdOf(request), { cursor: query.data.cursor, limit: EVENTS_PAGE_SIZE }));
      } catch (err) {
        return sendReadFailure(reply, err);
      }
    });
  };
}

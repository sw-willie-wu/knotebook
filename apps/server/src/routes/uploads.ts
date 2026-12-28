import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { consumeTransferToken } from "../auth/consume-transfer-token.js";
import type { UserGate } from "../auth/session.js";
import { createTransferAuth, TRANSFER_OTHER_NOTE_MESSAGE } from "../auth/transfer-auth.js";
import { drainWithCap } from "../http/drain.js";
import { sendError, sendStorageQuotaExceeded } from "../http/errors.js";
import { TxAbort } from "../http/tx-abort.js";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { SiteLimits } from "../site-limits/store.js";
import { isForeignKeyViolation, isRetryableTxError } from "../db/pg-errors.js";
import {
  BLOCK_ANCHOR_RE,
  TOP_SECTION_ID,
  uploadKindOfMime,
  type NoteFileTextStatesDto,
  type UploadResponseDto,
} from "@knotebook/shared";
import { uploads } from "../db/schema.js";
import type { ExtractionService } from "../extraction/sweep.js";
import type { TextRetryHandler } from "../extraction/text-retry.js";
import type { FileTextStates } from "../extraction/text-state.js";
import type { GroupTestHook } from "../groups/test-hook.js";
import { resolveNoteAccess, resolveRole, UUID_RE } from "../notes/service.js";
import type { NotificationHub } from "../notifications/hub.js";
import { recordUploadFinished } from "../notifications/upload-finished.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { TOO_MANY_READS_MESSAGE } from "../references/messages.js";
import { spaceOfNote } from "../storage/space.js";
import { StorageQuotaExceeded } from "../storage/tx/quota.js";
import { quotaErrorDetail } from "../storage/usage.js";
import { precheckQuotaDetail, precheckUploadRoom, receiveUploadPart, refuse } from "../uploads/receive.js";
import { deleteUploadFilesAnyName, sendUploadFile, uploadFilePath, uploadTempPath } from "../uploads/service.js";
import { insertUploadInTx } from "../uploads/tx/insert-upload.js";

export { echoablePrefix, undeclaredPrefixMessage, uploadDrainCap, UNSUPPORTED_UPLOAD_MESSAGE } from "../uploads/receive.js";

export interface UploadsRouteDeps {
  db: Db;
  config: AppConfig;
  siteLimits: SiteLimits;
  gate: UserGate;
  limiters: { upload: FixedWindowLimiter; bearerMiss: FixedWindowLimiter; tokenRead: FixedWindowLimiter; contentRead: FixedWindowLimiter };
  uploadsDir: string;
  groupTestHook?: GroupTestHook;
  storageLockTimeoutMs: number;
  notifications?: NotificationHub;
  extraction?: Pick<ExtractionService, "kick">;
  fileTextStates: FileTextStates;
  retryText: TextRetryHandler;
}

const finishedBodySchema = z.object({ blockId: z.string() }).strict();

const TEXT_STATE_IDS_MAX = 100;
const textStatesQuerySchema = z
  .object({
    ids: z
      .string()
      .transform(ids => [...new Set(ids.toLowerCase().split(","))])
      .pipe(z.array(z.string().regex(UUID_RE)).max(TEXT_STATE_IDS_MAX)),
  })
  .strict();

/**
 * Multipart parsing and its CSRF exemption are done by the global onRequest in app.ts; @fastify/multipart must be registered on the top-level app (not an encapsulated plugin).
 * Transfer tokens (#200) are accepted besides sessions; ordinary PAT/OAuth Bearer tokens are not (docs/api-tokens.md). The POST preHandler order is a contract, all before
 * request.parts(): authentication → token's note = path note → current role → upload limiter → storage-room pre-check (so a refusal for space doesn't burn the token) → atomic
 * consumption. Refusals between authentication and token consumption, and the handler's refusals while the file streams in (415 after the head, 413 or 409 past the cap), close the
 * connection instead of reading the rest of a possibly huge body. Any failure after consumption burns the token, including the in-transaction 409 storage_quota_exceeded (same code
 * and shape as the pre-check) and 409 server_busy (space-lock timeout/deadlock). CSRF stays exempt: Bearer isn't an ambient credential.
 */
export function uploadsRoutes(deps: UploadsRouteDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    const transferAuth = createTransferAuth({
      db: deps.db,
      gate: deps.gate,
      authenticate: app.authenticate,
      limiters: { bearerMiss: deps.limiters.bearerMiss },
    });
    const uploadAuth = transferAuth.require("upload");
    const downloadAuth = transferAuth.require("download");

    async function authAndAuthorize(request: FastifyRequest, reply: FastifyReply): Promise<void> {
      await uploadAuth(request, reply);
      if (reply.sent) {
        drainWithCap(request);
        return;
      }

      const { id: noteId } = request.params as { id: string };
      const userId = request.user!.id;
      const transfer = request.transfer;

      // Before the role check: a token for note A used on note B always gets the same 403, so B's existence isn't leaked. DB ids are lowercase, UUID_RE accepts uppercase.
      if (transfer !== undefined && transfer.noteId !== noteId.toLowerCase()) {
        sendError(refuse(reply), 403, "forbidden", TRANSFER_OTHER_NOTE_MESSAGE);
        return;
      }

      const access = await resolveNoteAccess(deps.db, userId, noteId);
      if (access.role === "none") {
        sendError(refuse(reply), 404, "not_found", "No note with that id.");
        return;
      }
      if (access.role === "viewer") {
        sendError(refuse(reply), 403, "forbidden", "You don't have edit access to this note.");
        return;
      }

      // Before consuming the token, so a 429 doesn't burn it.
      if (!deps.limiters.upload.consume(userId)) {
        sendError(refuse(reply), 429, "too_many_requests", "Too many requests. Wait a moment and try again.");
        return;
      }

      // Before consuming the token, so a refusal for room doesn't burn it.
      if (!(await precheckUploadRoom(deps.db, request, reply, spaceOfNote(access)))) return;

      if (transfer !== undefined && !(await consumeTransferToken(deps.db, transfer.id))) {
        transferAuth.rejectInvalid(request, reply);
        return;
      }
    }

    app.post("/api/notes/:id/uploads", { preHandler: authAndAuthorize }, async (request, reply) => {
      const { id: noteId } = request.params as { id: string };
      const userId = request.user!.id;
      const room = request.uploadRoom ?? null;

      const id = randomUUID();
      const finalPath = uploadFilePath(deps.uploadsDir, id);
      const tempPath = uploadTempPath(deps.uploadsDir, id);

      const received = await receiveUploadPart(request, { tempPath, siteLimits: deps.siteLimits, room });
      if (!received.ok) {
        await deleteUploadFilesAnyName(deps.uploadsDir, [id], request.log);
        return received.reply(reply, { quotaDetail: () => precheckQuotaDetail(deps.db, request) });
      }
      const { fileName, mime } = received;

      const input = {
        id, noteId: noteId.toLowerCase(), uploaderId: userId, mime, size: received.size, fileName, tempPath, finalPath, lockTimeoutMs: deps.storageLockTimeoutMs,
      };
      try {
        await deps.groupTestHook?.("upload-received", { noteId: input.noteId });
        await deps.groupTestHook?.("upload-authorized", { noteId: input.noteId });
        await deps.db.transaction(tx => insertUploadInTx(tx, input, deps.groupTestHook));
      } catch (err) {
        // No DB row, no file under either name (the rename may have run before a failed commit).
        await deleteUploadFilesAnyName(deps.uploadsDir, [id], request.log);
        if (err instanceof StorageQuotaExceeded) return sendStorageQuotaExceeded(reply, await quotaErrorDetail(deps.db, request.user!, err));
        // Note deleted mid-request (KEY SHARE finds 0 rows), or the uploader's role was lost during the upload.
        if (err instanceof TxAbort) return sendError(reply, err.status, err.errCode, err.message);
        // Defense in depth: the note KEY SHARE is already held, so the INSERT shouldn't hit the FK.
        if (isForeignKeyViolation(err)) return sendError(reply, 404, "not_found", "No note with that id.");
        if (isRetryableTxError(err)) return sendError(reply, 409, "server_busy", "The server is busy. Try again in a moment.");
        throw err;
      }
      deps.extraction?.kick();

      const body: UploadResponseDto = { id, url: `/api/uploads/${id}`, mime, kind: uploadKindOfMime(mime) };
      return reply.code(201).send(body);
    });

    // Unlike other notes routes this is 403, not 404: the upload id is an unguessable randomUUID(), so confirming it exists leaks nothing, and 403 says "found, no access".
    app.get("/api/uploads/:id", { preHandler: downloadAuth }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.user!.id;
      const transfer = request.transfer;

      if (!UUID_RE.test(id)) {
        return sendError(reply, 404, "not_found", "No file with that id.");
      }

      const [row] = await deps.db.select().from(uploads).where(eq(uploads.id, id)).limit(1);
      if (!row) {
        return sendError(reply, 404, "not_found", "No file with that id.");
      }

      // A transfer token binds one note; same 403 as an invisible upload.
      if (transfer !== undefined && row.noteId !== transfer.noteId) {
        return sendError(reply, 403, "forbidden", "This transfer token is for a different file.");
      }

      const role = await resolveRole(deps.db, userId, row.noteId);
      if (role === "none") {
        return sendError(reply, 403, "forbidden", "You don't have access to this file.");
      }

      // Same key and instance as auth/bearer.ts.
      if (transfer !== undefined && !deps.limiters.tokenRead.consume(`token:${userId}`)) {
        return sendError(reply, 429, "too_many_requests", "Too many requests. Wait a moment and try again.");
      }

      return sendUploadFile(request, reply, row, deps.uploadsDir);
    });

    app.get("/api/notes/:id/file-text-states", { preHandler: app.authenticate }, async (request, reply) => {
      const { id: noteId } = request.params as { id: string };
      const userId = request.user!.id;
      if ((await resolveNoteAccess(deps.db, userId, noteId)).role === "none") return sendError(reply, 404, "not_found", "No note with that id.");
      const query = textStatesQuerySchema.safeParse(request.query ?? {});
      if (!query.success) return sendError(reply, 400, "invalid_body", "Invalid query parameters.");
      if (!deps.limiters.contentRead.consume(userId)) return sendError(reply, 429, "too_many_requests", TOO_MANY_READS_MESSAGE);
      const body: NoteFileTextStatesDto = { files: await deps.fileTextStates.forNote(noteId.toLowerCase(), query.data.ids) };
      return reply.send(body);
    });

    // Without access to the note 403, as for the download above.
    app.post("/api/uploads/:id/text-retry", { preHandler: app.authenticate }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const [row] = UUID_RE.test(id) ? await deps.db.select({ noteId: uploads.noteId }).from(uploads).where(eq(uploads.id, id)).limit(1) : [];
      if (!row) return sendError(reply, 404, "not_found", "No file with that id.");
      const { role } = await resolveNoteAccess(deps.db, request.user!.id, row.noteId);
      if (role === "none") return sendError(reply, 403, "forbidden", "You don't have access to this file.");
      if (role === "viewer") return sendError(reply, 403, "forbidden", "You don't have edit access to this note.");
      return deps.retryText(request, reply, "upload", id);
    });

    // Session only, like the bell it feeds. A repeat is a no-op: one notification per upload.
    app.post("/api/uploads/:id/finished", { preHandler: app.authenticate }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = finishedBodySchema.safeParse(request.body ?? {});
      if (!body.success || !BLOCK_ANCHOR_RE.test(body.data.blockId) || body.data.blockId === TOP_SECTION_ID) {
        return sendError(reply, 400, "invalid_body", "Invalid request body.");
      }
      const userId = request.user!.id;
      const { outcome, created } = await recordUploadFinished(deps.db, { userId, uploadId: id, blockId: body.data.blockId });
      if (outcome === "not_found") return sendError(reply, 404, "not_found", "No file with that id.");
      if (outcome === "not_uploader") return sendError(reply, 403, "forbidden", "You didn't upload this file.");
      if (outcome === "no_access") return sendError(reply, 403, "forbidden", "You don't have access to this file.");
      if (outcome === "created") deps.notifications?.notifyCreated(created);
      return reply.code(204).send();
    });
  };
}

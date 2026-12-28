/**
 * The library page. Session only, except the file download (below). 403 versus 404 follows routes/groups.ts, except that being a site admin grants nothing here: anyone
 * outside the space (a missing or malformed group, a non-member, a site admin who isn't a member, another user's personal space) gets
 * the same 404 as a missing group or item; a group member whose role isn't a library role, or who lacks the delete right, gets 403.
 * The file download is the exception: like attachment downloads it answers 403 for an item that exists but can't be read, and it also
 * serves non-members through a same-space note that references the file (`?note=`). Besides the session it takes a `space_file_download`
 * transfer token, which is bound to one file and one note and accepts no query parameters.
 * The list and the referrers count against `contentRead`, writes against `edit`, uploads against `upload`, text retries against `extractionRetry`, each after the access check.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { normalizeLinkTitle, type SpaceItemsPageDto, type SpaceLibraryFileUploadResultDto, type SpaceLibraryLinkAddResultDto } from "@knotebook/shared";
import type { UserGate } from "../auth/session.js";
import { createTransferAuth } from "../auth/transfer-auth.js";
import type { Db } from "../db/index.js";
import { isRetryableTxError } from "../db/pg-errors.js";
import type { ExtractionService } from "../extraction/sweep.js";
import type { TextRetryHandler } from "../extraction/text-retry.js";
import { withTextStates, type FileTextStates } from "../extraction/text-state.js";
import type { GroupTestHook } from "../groups/test-hook.js";
import { drainWithCap } from "../http/drain.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { TxAbort } from "../http/tx-abort.js";
import { noNul } from "../notes/schemas.js";
import { resolveNoteAccess, UUID_RE } from "../notes/service.js";
import { canDeleteSpaceItem, canReadReferencedSpaceItem, canReadSpaceItem, libraryAccess, loadSpaceItem, type ItemReadResult } from "../references/access.js";
import { parseLinkInput } from "../references/link-input.js";
import {
  INVALID_CURSOR_MESSAGE,
  INVALID_LINK_TITLE_MESSAGE,
  LIBRARY_FORBIDDEN_MESSAGE,
  LIBRARY_SPACE_NOT_FOUND_MESSAGE,
  REFERENCE_BUSY_MESSAGE,
  REFERENCE_NOTE_NOT_FOUND_MESSAGE,
  SPACE_FILE_FORBIDDEN_MESSAGE,
  SPACE_FILE_NOT_FOUND_MESSAGE,
  SPACE_ITEM_DELETE_FORBIDDEN_MESSAGE,
  SPACE_ITEM_NOT_A_LINK_MESSAGE,
  SPACE_ITEM_NOT_FOUND_MESSAGE,
  TOO_MANY_READS_MESSAGE,
  TOO_MANY_REQUESTS_MESSAGE,
  TOO_MANY_WRITES_MESSAGE,
} from "../references/messages.js";
import { InvalidCursorError, listItemReferrers, listSpaceItems, readSpaceItem } from "../references/queries.js";
import type { SiteLimits } from "../site-limits/store.js";
import { insertLibraryFileInTx } from "../space-items/tx/insert-file.js";
import { addLibraryLinkInTx, deleteSpaceItemInTx, renameLinkInTx } from "../space-items/tx/library.js";
import { sendSpaceFileInsertFailure } from "../space-items/upload-failure.js";
import { spaceOfNote, type StorageSpace } from "../storage/space.js";
import { precheckQuotaDetail, precheckUploadRoom, receiveUploadPart, refuse } from "../uploads/receive.js";
import { deleteUploadFiles, deleteUploadFilesAnyName, sendUploadFile, uploadFilePath, uploadTempPath } from "../uploads/service.js";

export interface SpaceItemsRouteDeps {
  db: Db;
  siteLimits: SiteLimits;
  gate: UserGate;
  uploadsDir: string;
  storageLockTimeoutMs: number;
  limiters: { contentRead: FixedWindowLimiter; edit: FixedWindowLimiter; upload: FixedWindowLimiter; bearerMiss: FixedWindowLimiter; tokenRead: FixedWindowLimiter };
  groupTestHook?: GroupTestHook;
  extraction?: Pick<ExtractionService, "kick">;
  fileTextStates: FileTextStates;
  retryText: TextRetryHandler;
}

const PAGE_SIZE_DEFAULT = 50;
const PAGE_SIZE_MAX = 100;
const QUERY_TEXT_MAX = 200;

const listQuerySchema = z
  .object({
    kind: z.enum(["file", "link"]),
    q: z.string().max(QUERY_TEXT_MAX).refine(noNul).optional(),
    type: z.enum(["document", "image", "media", "other"]).optional(),
    sort: z.enum(["created", "size", "title"]).optional(),
    cursor: z.string().optional(),
    referencedBy: z.string().optional(),
    text: z.literal("unread").optional(),
    limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(PAGE_SIZE_MAX)).optional(),
  })
  .strict();
const referrersQuerySchema = z
  .object({
    cursor: z.string().optional(),
    limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(PAGE_SIZE_MAX)).optional(),
  })
  .strict();
const renameBodySchema = z.object({ title: z.string().nullable() }).strict();
const fileQuerySchema = z.object({ note: z.string().optional() }).strict();
const tokenFileQuerySchema = z.object({}).strict();

const INVALID_BODY = "Invalid request body.";
const INVALID_QUERY = "Invalid query parameters.";

const SPACE_ROUTES = ["/api/spaces/me/items", "/api/spaces/groups/:groupId/items"] as const;

type LoadedItem = NonNullable<Awaited<ReturnType<typeof loadSpaceItem>>>;

export function spaceItemsRoutes(deps: SpaceItemsRouteDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    const fileAuth = createTransferAuth({ db: deps.db, gate: deps.gate, authenticate: app.authenticate, limiters: { bearerMiss: deps.limiters.bearerMiss } })
      .require("space_file_download");

    function spaceOfRequest(request: FastifyRequest): StorageSpace {
      const { groupId } = request.params as { groupId?: string };
      return groupId === undefined ? { kind: "user", id: request.user!.id } : { kind: "group", id: groupId.toLowerCase() };
    }

    /** Replies and returns null unless the caller is a library member of the space in the path; `onRefuse` prepares the reply first. */
    async function memberSpace(request: FastifyRequest, reply: FastifyReply, onRefuse: (r: FastifyReply) => FastifyReply = r => r): Promise<StorageSpace | null> {
      const space = spaceOfRequest(request);
      const access = await libraryAccess(deps.db, request.user!.id, space);
      if (access === "ok") return space;
      if (access === "not_found") sendError(onRefuse(reply), 404, "not_found", LIBRARY_SPACE_NOT_FOUND_MESSAGE);
      else sendError(onRefuse(reply), 403, "forbidden", LIBRARY_FORBIDDEN_MESSAGE);
      return null;
    }

    /** Replies and returns null unless the item exists and the caller is a library member of its space. */
    async function memberItem(request: FastifyRequest, reply: FastifyReply): Promise<LoadedItem | null> {
      const { id } = request.params as { id: string };
      const item = await loadSpaceItem(deps.db, id);
      const access = item === undefined ? "not_found" : await libraryAccess(deps.db, request.user!.id, spaceOfNote(item));
      if (access === "ok") return item!;
      if (access === "not_found") sendError(reply, 404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
      else sendError(reply, 403, "forbidden", LIBRARY_FORBIDDEN_MESSAGE);
      return null;
    }

    function allowRead(request: FastifyRequest, reply: FastifyReply): boolean {
      if (deps.limiters.contentRead.consume(request.user!.id)) return true;
      sendError(reply, 429, "too_many_requests", TOO_MANY_READS_MESSAGE);
      return false;
    }

    function allowWrite(request: FastifyRequest, reply: FastifyReply): boolean {
      if (deps.limiters.edit.consume(request.user!.id)) return true;
      sendError(reply, 429, "too_many_requests", TOO_MANY_WRITES_MESSAGE);
      return false;
    }

    function sendTxFailure(reply: FastifyReply, err: unknown): FastifyReply {
      if (err instanceof TxAbort) return sendError(reply, err.status, err.errCode, err.message);
      if (isRetryableTxError(err)) return sendError(reply, 409, "server_busy", REFERENCE_BUSY_MESSAGE);
      throw err;
    }

    for (const base of SPACE_ROUTES) {
      app.get(base, { preHandler: app.authenticate }, async (request, reply) => {
        const space = await memberSpace(request, reply);
        if (space === null) return reply;
        const query = listQuerySchema.safeParse(request.query ?? {});
        if (!query.success) return sendError(reply, 400, "invalid_body", INVALID_QUERY);
        const { referencedBy, limit, sort, ...filters } = query.data;
        // Without this a member could learn which items a note they can't read references.
        if (referencedBy !== undefined && (!UUID_RE.test(referencedBy) || (await resolveNoteAccess(deps.db, request.user!.id, referencedBy)).role === "none")) {
          return sendError(reply, 404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
        }
        if (!allowRead(request, reply)) return reply;
        try {
          const page = await listSpaceItems(deps.db, request.user!.id, space, {
            ...filters,
            sort: sort ?? "created",
            limit: limit ?? PAGE_SIZE_DEFAULT,
            referencedBy: referencedBy?.toLowerCase(),
          });
          const body: SpaceItemsPageDto = { ...page, items: await withTextStates(deps.fileTextStates, page.items) };
          if (deps.fileTextStates.context() !== null) body.textStates = true;
          return reply.send(body);
        } catch (err) {
          if (err instanceof InvalidCursorError) return sendError(reply, 400, "invalid_body", INVALID_CURSOR_MESSAGE);
          throw err;
        }
      });

      app.post(`${base}/links`, { preHandler: app.authenticate }, async (request, reply) => {
        const space = await memberSpace(request, reply);
        if (space === null || !allowWrite(request, reply)) return reply;
        const link = parseLinkInput(request.body);
        if (!link.ok) return sendError(reply, 400, link.code, link.message);
        const input = { space, userId: request.user!.id, url: link.url, title: link.title, lockTimeoutMs: deps.storageLockTimeoutMs };
        let out: { itemId: string; created: boolean };
        try {
          out = await deps.db.transaction(tx => addLibraryLinkInTx(tx, input, deps.groupTestHook));
        } catch (err) {
          return sendTxFailure(reply, err);
        }
        const item = await readSpaceItem(deps.db, request.user!.id, out.itemId);
        if (item === null || item.kind !== "link") return sendError(reply, 404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
        const result: SpaceLibraryLinkAddResultDto = { item, created: out.created };
        return reply.code(out.created ? 201 : 200).send(result);
      });

      app.post(`${base}/files`, { preHandler: libraryUploadGate }, async (request, reply) => {
        const space = spaceOfRequest(request);
        const userId = request.user!.id;
        const id = randomUUID();
        const tempPath = uploadTempPath(deps.uploadsDir, id);
        const finalPath = uploadFilePath(deps.uploadsDir, id);

        const received = await receiveUploadPart(request, { tempPath, siteLimits: deps.siteLimits, room: request.uploadRoom ?? null });
        if (!received.ok) {
          await deleteUploadFilesAnyName(deps.uploadsDir, [id], request.log);
          return received.reply(reply, { quotaDetail: () => precheckQuotaDetail(deps.db, request) });
        }
        const input = {
          id, space, userId, mime: received.mime, size: received.size, fileName: received.fileName,
          tempPath, finalPath, lockTimeoutMs: deps.storageLockTimeoutMs,
        };
        try {
          await deps.groupTestHook?.("upload-received", space.kind === "group" ? { groupId: space.id } : {});
          await deps.db.transaction(tx => insertLibraryFileInTx(tx, input, deps.groupTestHook));
        } catch (err) {
          // The rename may have run before a failed commit, so either name can be on disk.
          await deleteUploadFilesAnyName(deps.uploadsDir, [id], request.log);
          const sent = await sendSpaceFileInsertFailure(deps.db, request, reply, err);
          if (sent !== null) return sent;
          throw err;
        }
        deps.extraction?.kick();
        const item = await readSpaceItem(deps.db, userId, id);
        if (item === null || item.kind !== "file") return sendError(reply, 404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
        const result: SpaceLibraryFileUploadResultDto = { item };
        return reply.code(201).send(result);
      });
    }

    async function libraryUploadGate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
      await app.authenticate(request, reply);
      if (reply.sent) {
        drainWithCap(request);
        return;
      }
      const space = await memberSpace(request, reply, refuse);
      if (space === null) return;
      if (!deps.limiters.upload.consume(request.user!.id)) {
        sendError(refuse(reply), 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
        return;
      }
      await precheckUploadRoom(deps.db, request, reply, space);
    }

    app.patch("/api/space-items/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const item = await memberItem(request, reply);
      if (item === null) return reply;
      const body = renameBodySchema.safeParse(request.body ?? {});
      if (!body.success) return sendError(reply, 400, "invalid_body", INVALID_BODY);
      if (item.kind !== "link") return sendError(reply, 400, "invalid_body", SPACE_ITEM_NOT_A_LINK_MESSAGE);
      const title = normalizeLinkTitle(body.data.title);
      if (!title.ok) return sendError(reply, 400, "invalid_title", INVALID_LINK_TITLE_MESSAGE);
      if (!allowWrite(request, reply)) return reply;
      const input = { itemId: item.id, userId: request.user!.id, title: title.title };
      try {
        await deps.db.transaction(tx => renameLinkInTx(tx, input));
      } catch (err) {
        return sendTxFailure(reply, err);
      }
      const updated = await readSpaceItem(deps.db, request.user!.id, item.id);
      if (updated === null) return sendError(reply, 404, "not_found", SPACE_ITEM_NOT_FOUND_MESSAGE);
      return reply.send({ item: updated });
    });

    app.delete("/api/space-items/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const item = await memberItem(request, reply);
      if (item === null) return reply;
      if (!(await canDeleteSpaceItem(deps.db, request.user!.id, item))) {
        return sendError(reply, 403, "forbidden", SPACE_ITEM_DELETE_FORBIDDEN_MESSAGE);
      }
      if (!allowWrite(request, reply)) return reply;
      const input = { itemId: item.id, userId: request.user!.id };
      let deleted: { kind: string };
      try {
        deleted = await deps.db.transaction(tx => deleteSpaceItemInTx(tx, input));
      } catch (err) {
        return sendTxFailure(reply, err);
      }
      if (deleted.kind === "file") await deleteUploadFiles(deps.uploadsDir, [item.id], request.log);
      return reply.code(204).send();
    });

    // Not `canDeleteSpaceItem`: whoever may upload the same file again may have it read again.
    app.post("/api/space-items/:id/text-retry", { preHandler: app.authenticate }, async (request, reply) => {
      const item = await memberItem(request, reply);
      if (item === null) return reply;
      if (item.kind !== "file") return sendError(reply, 404, "not_found", SPACE_FILE_NOT_FOUND_MESSAGE);
      return deps.retryText(request, reply, "item", item.id);
    });

    app.get("/api/space-items/:id/referrers", { preHandler: app.authenticate }, async (request, reply) => {
      const item = await memberItem(request, reply);
      if (item === null) return reply;
      const query = referrersQuerySchema.safeParse(request.query ?? {});
      if (!query.success) return sendError(reply, 400, "invalid_body", INVALID_QUERY);
      if (!allowRead(request, reply)) return reply;
      try {
        return reply.send(await listItemReferrers(deps.db, request.user!.id, item.id, { cursor: query.data.cursor, limit: query.data.limit ?? PAGE_SIZE_DEFAULT }));
      } catch (err) {
        if (err instanceof InvalidCursorError) return sendError(reply, 400, "invalid_body", INVALID_CURSOR_MESSAGE);
        throw err;
      }
    });

    app.get("/api/space-items/:id/file", { preHandler: fileAuth }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.user!.id;
      const transfer = request.transfer;
      if (transfer !== undefined && id.toLowerCase() !== transfer.spaceItemId) {
        return sendError(reply, 403, "forbidden", "This transfer token is for a different file.");
      }
      const item = await loadSpaceItem(deps.db, id);
      if (item === undefined || item.kind !== "file") return sendError(reply, 404, "not_found", SPACE_FILE_NOT_FOUND_MESSAGE);
      let access: ItemReadResult;
      if (transfer !== undefined) {
        if (!tokenFileQuerySchema.safeParse(request.query ?? {}).success) return sendError(reply, 400, "invalid_body", INVALID_QUERY);
        // Not canReadSpaceItem: library membership must not keep a token working once its note stops referencing the file.
        access = await canReadReferencedSpaceItem(deps.db, userId, item.id, transfer.noteId);
      } else {
        const query = fileQuerySchema.safeParse(request.query ?? {});
        if (!query.success) return sendError(reply, 400, "invalid_body", INVALID_QUERY);
        access = await canReadSpaceItem(deps.db, userId, item.id, query.data.note === undefined ? null : { noteId: query.data.note });
      }
      if (access === "not_found") return sendError(reply, 404, "not_found", SPACE_FILE_NOT_FOUND_MESSAGE);
      if (access === "forbidden") return sendError(reply, 403, "forbidden", SPACE_FILE_FORBIDDEN_MESSAGE);
      // Same key and instance as auth/bearer.ts.
      if (transfer !== undefined && !deps.limiters.tokenRead.consume(`token:${userId}`)) {
        return sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
      }
      return sendUploadFile(request, reply, { id: item.id, mime: item.mime!, fileName: item.fileName }, deps.uploadsDir, "spaceItemId");
    });
  };
}

/**
 * A short-lived, single-note, single-purpose token so a shell `curl` can upload or download a
 * file: an MCP credential can't be sent from a shell and file bytes don't fit in tool
 * arguments. "Either upload" means `upload` or `space_file_upload`. The order is a contract:
 * `space_item_id` given with the wrong purpose, or missing → invalid_body (nothing charged) →
 * either upload → `requireWriteScope` (charges `tokenWrite`) → `resolveNoteAccess` (none → the
 * same not_found string; either upload + viewer → forbidden) → either download → charge
 * `contentRead` (no presence: signing isn't reading) → space_file_download → the item must be a
 * file that passes `canReadSpaceItemViaNote` (else one not_found string) → either upload →
 * storage-full pre-check (full → storage_quota_exceeded, nothing signed) → space_file_upload →
 * reference-limit pre-check (lock-free; the upload checks again) → transaction (only those
 * three statements) → cleanup outside it. Token path only: a
 * session is a same-origin browser that can already upload and view with its cookie. The
 * plaintext appears only in the response body; SQL parameters carry only the hash; `runTool`
 * logs only `{err, tool}` on exceptions.
 */
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { formatBytes, MAX_NOTE_REFERENCES } from "@knotebook/shared";
import { hashToken } from "../../auth/api-token.js";
import { deleteExpiredTransferTokens } from "../../auth/transfer-cleanup.js";
import {
  MAX_PENDING_UPLOAD_TOKENS,
  TRANSFER_TOKENS_EXPIRY_CHK,
  TRANSFER_TOKENS_NOTE_FK,
  TRANSFER_TOKENS_SPACE_ITEM_FK,
  generateTransferToken,
  isUploadPurpose,
  type TransferPurpose,
} from "../../auth/transfer-token.js";
import {
  issueTransferTokenInTx,
  type IssueTransferTokenInput,
  type IssueTransferTokenResult,
} from "../../auth/tx/issue-transfer-token.js";
import { checkViolationConstraint, isForeignKeyViolation, pgErrorSummary } from "../../db/pg-errors.js";
import { users } from "../../db/schema.js";
import { redactDbError } from "../../lib/redact-db-error.js";
import { NOTE_ID, noNul } from "../../notes/schemas.js";
import { resolveNoteAccess, UUID_RE } from "../../notes/service.js";
import { canReadSpaceItemViaNote, loadSpaceItem } from "../../references/access.js";
import { REFERENCE_LIMIT_MESSAGE } from "../../references/messages.js";
import { countNoteReferences } from "../../references/queries.js";
import { spaceOfNote } from "../../storage/space.js";
import { canViewSpaceUsage, isSpaceFull, readSpaceUsage } from "../../storage/usage.js";
import { NOTE_NOT_FOUND_MESSAGE, READ_RATE_LIMITED_MESSAGE } from "../note-read.js";
import { toolError, toolResult } from "../tool-result.js";
import { requireWriteScope } from "../write-scope.js";
import type { McpToolCtx } from "../context.js";

const DOWNLOAD_PURPOSES_SENTENCE =
  "`download` fetches the note's attachments (files uploaded to it; their ids appear as `/api/uploads/<id>` in its markdown); `space_file_download` " +
  "fetches one file from its space's library that the note references, given as `space_item_id` (list_note_references " +
  "has the ids).";

export const CREATE_TRANSFER_TOKEN_DESCRIPTION_RW =
  "Get a short-lived token that lets a shell command upload a file to a note or download a file from it — your MCP " +
  "credential can't be sent that way, and file bytes don't fit in tool arguments. An upload can be an image (PNG, JPEG, GIF, WebP or SVG), audio, video, " +
  "a PDF, an Office or OpenDocument file, or a text file. `upload` stores it as an attachment of the note, to be put in the note's " +
  "content with edit_note; `space_file_upload` stores it in the library of the space the note is in when the file is sent and adds " +
  "it to the note's references, with no edit_note needed. Both need edit access to the note and are good for one file. " +
  DOWNLOAD_PURPOSES_SENTENCE +
  " Tokens expire within 10 minutes (see `expiresAt`). The result has a ready `curl` " +
  "command: send the token only to that address, in the `Authorization` header.";

export const CREATE_TRANSFER_TOKEN_DESCRIPTION_RO =
  "Get a short-lived token that lets a shell command download a file from a note — your MCP credential can't be sent that " +
  "way, and file bytes don't fit in tool arguments. " +
  DOWNLOAD_PURPOSES_SENTENCE +
  " Tokens expire within 10 minutes (see `expiresAt`). The result has a ready `curl` command: send the token only to " +
  "that address, in the `Authorization` header.";

const NOTE_ID_DESCRIBE = "The note's id, as returned by list_notes or search_notes.";
const DOWNLOAD_PURPOSES_DESCRIBE = "`download` fetches its attachments; `space_file_download` fetches the one library file named by `space_item_id`.";
const SPACE_ITEM_ID_DESCRIBE =
  "Only with `space_file_download`, which requires it: the id of a file from the note's space library that the note " +
  "references, as listed by list_note_references.";

/** Its own instance, not `NOTE_ID`: a schema object shared by two fields is published as a `$ref` to the first. Same shape as `NOTE_ID`. */
const SPACE_ITEM_ID = z.string().regex(UUID_RE).refine(noNul).transform(s => s.toLowerCase());

/** A read-only credential sending `upload` gets the SDK's input error; the handler doesn't run. */
export const createTransferTokenInputRw = {
  note_id: NOTE_ID.describe(NOTE_ID_DESCRIBE),
  purpose: z
    .enum(["upload", "space_file_upload", "download", "space_file_download"])
    .describe(
      "`upload` stores one file as an attachment of the note (then put it in the note's content with edit_note); " +
        "`space_file_upload` stores one file in the library of the note's space and adds it to the note's references, with no " +
        "edit_note needed; " +
        DOWNLOAD_PURPOSES_DESCRIBE
    ),
  space_item_id: SPACE_ITEM_ID.optional().describe(SPACE_ITEM_ID_DESCRIBE),
};
export const createTransferTokenInputRo = {
  note_id: NOTE_ID.describe(NOTE_ID_DESCRIBE),
  purpose: z.enum(["download", "space_file_download"]).describe(DOWNLOAD_PURPOSES_DESCRIBE),
  space_item_id: SPACE_ITEM_ID.optional().describe(SPACE_ITEM_ID_DESCRIBE),
};

export const createTransferTokenOutput = {
  purpose: z.enum(["upload", "space_file_upload", "download", "space_file_download"]),
  noteId: z.string(),
  token: z.string(),
  expiresAt: z.string().describe("When the token stops working (ISO 8601)."),
  url: z.string(),
  method: z.enum(["POST", "GET"]),
  curl: z.string(),
  next: z.string().describe("What to do with the reply, and what its status codes mean."),
};

/** Wording is pinned by `test/transfer-tokens.test.ts`. 403/429 don't burn the token, except a 403 for a role lost mid-upload (the per-IP
 * `bearerMiss` 429 only replaces a 401), so the text says "this rejection doesn't use up the
 * token", not "the token is still unused": in the bearerMiss case it may already be used.
 * 413/415/400 burn it. A 404 is either the pre-consumption role re-check or the note deleted
 * mid-upload. A note deleted after issue but before upload gives 401 (token row cascaded), covered
 * by "A 401 means the token can't be used". storage_quota_exceeded: space already full → token not
 * consumed (the same token works once space is freed); the declared length is over the room →
 * answered before reading, not consumed; doesn't fit once the file is streaming, or in the transaction → 409, token
 * burned. server_busy burns the token. */
export const UPLOAD_NEXT =
  "The reply is JSON `{id, url, mime, kind}`, where `kind` is `image`, `audio`, `video` or `file`. Put an image (PNG, JPEG, GIF, WebP or SVG) in the note with " +
  "edit_note using markdown `![description](url)`, audio as `<audio src=\"url\" data-name=\"name\"></audio>`, video as `<video src=\"url\" data-name=\"name\"></video>` and any other file as `<embed src=\"url\" data-name=\"name\">`, with `url` exactly as returned " +
  "(`/api/uploads/<id>`, relative). The token is good for one upload until `expiresAt`. A 401 " +
  "means the token can't be used (expired, already used, or revoked) — ask for a new one. A 403 or 429 doesn't use the " +
  "token up (after a 429, wait a moment and retry), unless the 403 is for a role lost while the file was uploading; a 404 means the note is gone or you can no longer see it, and one that comes while the file is uploading comes after the token was used up. " +
  "A 409 `storage_quota_exceeded` means the note's storage space has no room for this file: don't retry until space has been freed, and then ask for a new token. " +
  "A 409 `server_busy` means the server was busy and the token is used up: ask for a new token and retry. Once the server has started reading the file, a " +
  "rejection (for example 413: over the size limit, 415: not a supported type — an image (PNG, JPEG, GIF, WebP or SVG), audio, video, a PDF, an Office or OpenDocument file, or a text file) still uses the token up. If curl reports a connection error (a reset or a failed send) instead of a status, the server most likely refused the file — too large, not a supported type, or no room in the space — and the token is used up: check the file's size, type and the space's room before asking for a new token.";

/**
 * Wording is pinned by `test/mcp-transfer.test.ts`; the statuses are those of `POST /api/notes/:id/references/files` for the address as
 * given, checked in `test/transfer-tokens.test.ts`. Before consumption (token unused): 403 (role, scope), 404 (role none), 429 (upload
 * limiter, or bearerMiss in place of a 401), the 409s for no room and for 200 references. After it (token used up): anything once the
 * body is read, including the transaction's 409 `reference_limit_reached` (references added while uploading), 404 (note trashed
 * meanwhile, or moved to another space while the transaction waited for the note lock; a move earlier in the upload just stores the
 * file in the new space; the one 404 not named in the text is the new file deleted before the reply was built) and 403 (role lost
 * meanwhile). The connection-error advice says "retry with the same
 * token" because a pre-check refusal closes the connection without consuming it, while a refusal mid-stream has already consumed it.
 */
export const SPACE_FILE_UPLOAD_NEXT =
  "The reply is JSON `{item, reference}`: `item` is the file as stored in the library of the space the note is in (its `id`, " +
  "`fileName`, `mime`, `size` and a few more fields) and `reference.id` is the note's new reference to it; list_note_references " +
  "shows them as `itemId` and `referenceId`. The file is already among the note's references, so there is nothing to add with " +
  "edit_note. The token is good for one upload until `expiresAt`. A 401 means the token can't be used (expired, already used, " +
  "or revoked) — ask for a new one. A 403 or 429 doesn't use the token up (after a 429, wait a moment and retry), unless the " +
  "403 is for a role lost while the file was uploading; a 404 means the note is gone or you can no longer see it, or it was " +
  "moved to another space just as the server was storing the file, and one that comes while the file is uploading comes after " +
  "the token was used up. A 409 `reference_limit_reached` means the note already " +
  `has ${MAX_NOTE_REFERENCES} references, the most it can have: it doesn't use the token up unless the ${MAX_NOTE_REFERENCES}th was added while the file was ` +
  "uploading, so once one has been removed, retry with the same token, and ask for a new one if that answers 401. A 409 " +
  "`storage_quota_exceeded` means the note's storage space has no room for this file: don't retry until space has been freed, " +
  "and then ask for a new token. A 409 `server_busy` means the server was busy and the token is used up: ask for a new token " +
  "and retry. Once the server has started reading the file, a rejection (for example 413: over the size limit, 415: not a " +
  "supported type — an image (PNG, JPEG, GIF, WebP or SVG), audio, video, a PDF, an Office or OpenDocument file, or a text " +
  "file) still uses the token up. If curl reports a connection error (a reset or a failed send) instead of a status, the " +
  `server most likely refused the file — too large, not a supported type, no room in the space, or the note already has ${MAX_NOTE_REFERENCES} ` +
  "references: check those before retrying with the same token, and ask for a new one if that answers 401.";

export const DOWNLOAD_NEXT =
  "Replace `<upload_id>` with the id from `/api/uploads/<id>` in the note's markdown. This token fetches the note's " +
  "attachments, any number of times until `expiresAt`; for a file from its space's library that the note references, " +
  "ask for a `space_file_download` token instead. A 401 means the token can't be used — ask for a new one. A 403 " +
  "means this token can't fetch that file: it isn't an attachment of this note, or you can no longer read this one. A 404 " +
  "means there is no file with that id. A 429 means too many requests: wait a moment and retry with the same token.";

/** Every status the token path of `GET /api/space-items/:id/file` can answer for the address as given (no query, so never its 400). A 404 needs the file deleted between the token check and the lookup; otherwise its deletion cascades the token row away (401). */
export const SPACE_FILE_DOWNLOAD_NEXT =
  "Run the `curl` as given: this token fetches only that one file, any number of times until `expiresAt`, while the " +
  "note still references it and both are in the same space. A 401 means the token can't be used (for example it " +
  "expired, the credential was revoked, or the file or the note was deleted permanently) — ask for a new one if you still need the " +
  "file. A 403 means it can't fetch that file now: the address names another file, the note no longer references it, " +
  "the note and the file are no longer in the same space, or you can no longer read the note. A 404 means the file " +
  "was just deleted. A 429 means too many requests: wait a moment and retry with the same token.";

export const SPACE_FILE_NOT_REFERENCED_MESSAGE = "This note has no reference to a file with that id in its own space's library.";
export const SPACE_ITEM_ID_REQUIRED_MESSAGE =
  "`space_file_download` needs `space_item_id`: the id of a file from the note's space library that the note references, " +
  "as listed by list_note_references.";
export const SPACE_ITEM_ID_UNEXPECTED_MESSAGE = "`space_item_id` is only taken with `space_file_download`.";

export const VIEWER_UPLOAD_MESSAGE = "You can read this note but not edit it, so you can't upload files to it.";
export const REVOKED_MESSAGE = "This credential was revoked or expired while the request was being handled.";
/** The "5" is a literal kept in step with `MAX_PENDING_UPLOAD_TOKENS` by assertions in `mcp-transfer.test.ts`. */
export const TOO_MANY_PENDING_MESSAGE =
  "This credential already has 5 unused upload tokens (of either upload purpose). Use them, or wait for them to expire (within 10 minutes), before asking for another.";

/** Visible only to those who may view the space's usage (owner, manageGroup, site admin). */
export function storageFullVisibleMessage(usedBytes: number, quotaBytes: number): string {
  return (
    `This note's storage space is full (${formatBytes(usedBytes)} of ${formatBytes(quotaBytes)} used), so no file can be uploaded to it. ` +
    "A site admin can assign a larger storage plan; deleting notes that have files also frees space."
  );
}

export const STORAGE_FULL_HIDDEN_MESSAGE =
  "This note's storage space is full, so no file can be uploaded to it. Ask the note's owner or a site admin for more space.";

export interface CreateTransferTokenArgs {
  note_id: string;
  purpose: TransferPurpose;
  space_item_id?: string;
}

export async function createTransferToken(args: CreateTransferTokenArgs, ctx: McpToolCtx): Promise<CallToolResult> {
  const parentTokenId = ctx.tokenId;
  if (ctx.authKind !== "token" || parentTokenId === null) throw new Error("create_transfer_token 只在 token 路徑註冊");

  const spaceFile = args.purpose === "space_file_download";
  if (spaceFile && args.space_item_id === undefined) return toolError("invalid_body", SPACE_ITEM_ID_REQUIRED_MESSAGE);
  if (!spaceFile && args.space_item_id !== undefined) return toolError("invalid_body", SPACE_ITEM_ID_UNEXPECTED_MESSAGE);

  const upload = isUploadPurpose(args.purpose);
  if (upload) {
    const denied = requireWriteScope(ctx);
    if (denied !== null) return denied;
  }

  const access = await resolveNoteAccess(ctx.db, ctx.userId, args.note_id);
  if (access.role === "none") return toolError("not_found", NOTE_NOT_FOUND_MESSAGE);
  if (upload && access.role === "viewer") return toolError("forbidden", VIEWER_UPLOAD_MESSAGE);

  if (!upload && !ctx.limiters.contentRead.consume(ctx.userId)) {
    return toolError("too_many_requests", READ_RATE_LIMITED_MESSAGE);
  }

  if (spaceFile) {
    const item = await loadSpaceItem(ctx.db, args.space_item_id!);
    // Not canReadSpaceItem: the token is bound to this note, so library membership alone must not get one issued.
    if (item?.kind !== "file" || (await canReadSpaceItemViaNote(ctx.db, ctx.userId, item.id, args.note_id)) !== "ok") {
      return toolError("not_found", SPACE_FILE_NOT_REFERENCED_MESSAGE);
    }
  }

  if (upload) {
    const space = spaceOfNote(access);
    const usage = await readSpaceUsage(ctx.db, space);
    if (isSpaceFull(usage)) {
      const [me] = await ctx.db.select({ isAdmin: users.isAdmin }).from(users).where(eq(users.id, ctx.userId));
      return (await canViewSpaceUsage(ctx.db, { id: ctx.userId, isAdmin: me?.isAdmin === true }, space))
        ? toolError("storage_quota_exceeded", storageFullVisibleMessage(usage.usedBytes, usage.quotaBytes), {
            usedBytes: usage.usedBytes,
            quotaBytes: usage.quotaBytes,
          })
        : toolError("storage_quota_exceeded", STORAGE_FULL_HIDDEN_MESSAGE);
    }
  }

  if (args.purpose === "space_file_upload" && (await countNoteReferences(ctx.db, args.note_id)) >= MAX_NOTE_REFERENCES) {
    return toolError("reference_limit_reached", REFERENCE_LIMIT_MESSAGE);
  }

  const token = generateTransferToken();
  const input: IssueTransferTokenInput = {
    tokenHash: hashToken(token),
    parentTokenId,
    noteId: args.note_id,
    purpose: args.purpose,
    ...(spaceFile ? { spaceItemId: args.space_item_id! } : {}),
    maxPendingUploads: MAX_PENDING_UPLOAD_TOKENS,
  };
  let result: IssueTransferTokenResult;
  try {
    result = await ctx.db.transaction(tx => issueTransferTokenInTx(tx, input, ctx.hooks?.issueTransferToken));
  } catch (err) {
    if (isForeignKeyViolation(err) && pgErrorSummary(err).constraint === TRANSFER_TOKENS_NOTE_FK) {
      return toolError("not_found", NOTE_NOT_FOUND_MESSAGE);
    }
    if (isForeignKeyViolation(err) && pgErrorSummary(err).constraint === TRANSFER_TOKENS_SPACE_ITEM_FK) {
      return toolError("not_found", SPACE_FILE_NOT_REFERENCED_MESSAGE);
    }
    if (checkViolationConstraint(err) === TRANSFER_TOKENS_EXPIRY_CHK) return toolError("unauthorized", REVOKED_MESSAGE);
    throw redactDbError(ctx.log, err, "簽發 transfer token");
  }
  if (result.kind === "revoked") return toolError("unauthorized", REVOKED_MESSAGE);
  if (result.kind === "too_many_pending") return toolError("too_many_requests", TOO_MANY_PENDING_MESSAGE);

  // Fire-and-forget; logs only `pgErrorSummary` (code/constraint), since the raw error can carry query parameters.
  void deleteExpiredTransferTokens(ctx.db).catch((err: unknown) => {
    ctx.log.warn({ ...pgErrorSummary(err) }, "清理過期 transfer token 失敗");
  });

  const path: Record<TransferPurpose, () => string> = {
    upload: () => `/api/notes/${result.noteId}/uploads`,
    space_file_upload: () => `/api/notes/${result.noteId}/references/files`,
    download: () => "/api/uploads/<upload_id>",
    space_file_download: () => `/api/space-items/${args.space_item_id!}/file`,
  };
  const next: Record<TransferPurpose, string> = {
    upload: UPLOAD_NEXT,
    space_file_upload: SPACE_FILE_UPLOAD_NEXT,
    download: DOWNLOAD_NEXT,
    space_file_download: SPACE_FILE_DOWNLOAD_NEXT,
  };
  const url = `${ctx.publicOrigin}${path[args.purpose]()}`;
  const curl = upload
    ? `curl -sS -X POST -H "Authorization: Bearer ${token}" -F "file=@<path-to-file>" "${url}"`
    : `curl -sS -H "Authorization: Bearer ${token}" -o <output-file> "${url}"`;
  return toolResult({
    purpose: args.purpose,
    noteId: result.noteId,
    token,
    expiresAt: result.expiresAt.toISOString(),
    url,
    method: upload ? "POST" : "GET",
    curl,
    next: next[args.purpose],
  });
}

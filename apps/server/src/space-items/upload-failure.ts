import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "../db/index.js";
import { isRetryableTxError } from "../db/pg-errors.js";
import { sendError, sendStorageQuotaExceeded } from "../http/errors.js";
import { TxAbort } from "../http/tx-abort.js";
import { REFERENCE_BUSY_MESSAGE } from "../references/messages.js";
import { StorageQuotaExceeded } from "../storage/tx/quota.js";
import { quotaErrorDetail } from "../storage/usage.js";

/** For a space-file insert transaction that threw, after the caller deleted both files. Null means the caller rethrows. */
export async function sendSpaceFileInsertFailure(db: Db, request: FastifyRequest, reply: FastifyReply, err: unknown): Promise<FastifyReply | null> {
  if (err instanceof StorageQuotaExceeded) return sendStorageQuotaExceeded(reply, await quotaErrorDetail(db, request.user!, err));
  if (err instanceof TxAbort) return sendError(reply, err.status, err.errCode, err.message);
  if (isRetryableTxError(err)) return sendError(reply, 409, "server_busy", REFERENCE_BUSY_MESSAGE);
  return null;
}

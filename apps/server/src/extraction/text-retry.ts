import type { FastifyReply, FastifyRequest } from "fastify";
import type { TextRetryResponseDto } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { isRetryableTxError } from "../db/pg-errors.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { REFERENCE_BUSY_MESSAGE, SPACE_FILE_NOT_FOUND_MESSAGE, TOO_MANY_REQUESTS_MESSAGE } from "../references/messages.js";
import type { ExtractionService } from "./sweep.js";
import type { FileTextStates } from "./text-state.js";
import { queueRetryInTx, type RetryOutcome, type RetrySource } from "./tx/retry.js";

/** Call it only after the access check: it charges the caller's retries. */
export type TextRetryHandler = (request: FastifyRequest, reply: FastifyReply, source: RetrySource, id: string) => Promise<FastifyReply>;

export function createTextRetryHandler(deps: {
  db: Db;
  extraction: Pick<ExtractionService, "kick">;
  fileTextStates: Pick<FileTextStates, "context">;
  limiter: FixedWindowLimiter;
}): TextRetryHandler {
  return async (request, reply, source, id) => {
    if (!deps.limiter.consume(request.user!.id)) return sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
    const ctx = deps.fileTextStates.context();
    let outcome: RetryOutcome;
    try {
      outcome = ctx === null ? "unavailable" : await deps.db.transaction(tx => queueRetryInTx(tx, source, id, ctx));
    } catch (err) {
      if (isRetryableTxError(err)) return sendError(reply, 409, "server_busy", REFERENCE_BUSY_MESSAGE);
      throw err;
    }
    switch (outcome) {
      case "not_found":
        return sendError(reply, 404, "not_found", SPACE_FILE_NOT_FOUND_MESSAGE);
      case "too_large":
        return sendError(reply, 409, "text_retry_too_large", "This file is still larger than the site reads text from.");
      case "unavailable":
        return sendError(reply, 409, "text_retry_unavailable", "The text of this file can't be read again right now.");
      case "queued":
        deps.extraction.kick();
        break;
      case "already_pending":
        break;
    }
    return reply.send({ textState: { state: "pending" } } satisfies TextRetryResponseDto);
  };
}

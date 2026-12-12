/** Each operation is one `.transaction(` callback that is a single `xInTx(tx, …)` call (`test/unit/tx-nested-pool-borrow-structure.test.ts`); everything that needs the pool runs before it. */
import type { ErrorCode } from "@knotebook/shared";
import { REVOKED_MESSAGE } from "../auth/api-token.js";
import type { Db } from "../db/index.js";
import { isForeignKeyViolation, isRetryableTxError } from "../db/pg-errors.js";
import type { GroupTestHook } from "../groups/test-hook.js";
import { TxAbort } from "../http/tx-abort.js";
import { UUID_RE } from "../notes/service.js";
import {
  EDIT_NOT_FOUND_MESSAGE,
  REFERENCE_BUSY_MESSAGE,
  REFERENCE_NOT_FOUND_MESSAGE,
  REFERENCE_NOTE_NOT_FOUND_MESSAGE,
  REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE,
  REFERENCE_TARGET_NOTE_NOT_FOUND_MESSAGE,
} from "./messages.js";
import {
  addLinkReferenceInTx,
  addReferencesInTx,
  dedupeReferenceTargets,
  removeReferenceInTx,
  type AddLinkReferenceResult,
  type AddReferencesResult,
  type ReferenceActor,
  type ReferenceTargetInput,
} from "./tx/write.js";
import { isActorTokenRevoked } from "./tx/events.js";
import { revertReferenceEventInTx } from "./tx/revert.js";

export interface ReferenceServiceDeps { db: Db; storageLockTimeoutMs: number; groupTestHook?: GroupTestHook }
export type ReferenceWriteOutcome<T> = { ok: true; value: T } | { ok: false; status: number; code: ErrorCode; message: string };

const fail = (status: number, code: ErrorCode, message: string): ReferenceWriteOutcome<never> => ({ ok: false, status, code, message });

/** A target deleted for good between the lookups and the insert breaks the foreign key; a second attempt sees it gone. */
async function runWithRetry<T>(run: () => Promise<T>): Promise<ReferenceWriteOutcome<T>> {
  for (let attempt = 0; ; attempt++) {
    try {
      return { ok: true, value: await run() };
    } catch (err) {
      if (err instanceof TxAbort) return fail(err.status, err.errCode, err.message);
      // Before the retry below: a second attempt would fail the same way, and "busy" would tell the caller to retry.
      if (isActorTokenRevoked(err)) return fail(401, "unauthorized", REVOKED_MESSAGE);
      if (isForeignKeyViolation(err)) {
        if (attempt === 0) continue;
        return fail(409, "server_busy", REFERENCE_BUSY_MESSAGE);
      }
      if (isRetryableTxError(err)) return fail(409, "server_busy", REFERENCE_BUSY_MESSAGE);
      throw err;
    }
  }
}

export async function addReferences(
  deps: ReferenceServiceDeps,
  input: { noteId: string; actor: ReferenceActor; targets: ReferenceTargetInput[] },
): Promise<ReferenceWriteOutcome<AddReferencesResult>> {
  if (!UUID_RE.test(input.noteId)) return fail(404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
  for (const t of input.targets) {
    if (t.kind === "note" && !UUID_RE.test(t.noteId)) return fail(404, "not_found", REFERENCE_TARGET_NOTE_NOT_FOUND_MESSAGE);
    if (t.kind === "item" && !UUID_RE.test(t.itemId)) return fail(404, "not_found", REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE);
  }
  const txInput = {
    noteId: input.noteId.toLowerCase(),
    actor: input.actor,
    targets: dedupeReferenceTargets(input.targets),
    lockTimeoutMs: deps.storageLockTimeoutMs,
  };
  return runWithRetry(() => deps.db.transaction(tx => addReferencesInTx(tx, txInput)));
}

export async function removeReference(
  deps: ReferenceServiceDeps,
  input: { noteId: string; referenceId: string; actor: ReferenceActor },
): Promise<ReferenceWriteOutcome<void>> {
  if (!UUID_RE.test(input.noteId)) return fail(404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
  if (!UUID_RE.test(input.referenceId)) return fail(404, "not_found", REFERENCE_NOT_FOUND_MESSAGE);
  const txInput = { noteId: input.noteId.toLowerCase(), referenceId: input.referenceId.toLowerCase(), actor: input.actor };
  return runWithRetry(() => deps.db.transaction(tx => removeReferenceInTx(tx, txInput)));
}

/** `url` and `title` must already be through `normalizeLinkUrl` / `normalizeLinkTitle`. */
export async function addLinkReference(
  deps: ReferenceServiceDeps,
  input: { noteId: string; url: string; title: string | null; actor: ReferenceActor },
): Promise<ReferenceWriteOutcome<AddLinkReferenceResult>> {
  if (!UUID_RE.test(input.noteId)) return fail(404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
  const txInput = {
    noteId: input.noteId.toLowerCase(),
    url: input.url,
    title: input.title,
    actor: input.actor,
    lockTimeoutMs: deps.storageLockTimeoutMs,
  };
  return runWithRetry(() => deps.db.transaction(tx => addLinkReferenceInTx(tx, txInput, deps.groupTestHook)));
}

/** The caller checks edit access first, as for a content-edit revert; the transaction checks it again under the note lock. */
export async function revertReferenceEvent(
  deps: Pick<ReferenceServiceDeps, "db">,
  input: { noteId: string; eventId: string; actor: ReferenceActor },
): Promise<ReferenceWriteOutcome<{ editId: string }>> {
  if (!UUID_RE.test(input.noteId)) return fail(404, "not_found", REFERENCE_NOTE_NOT_FOUND_MESSAGE);
  if (!UUID_RE.test(input.eventId)) return fail(404, "not_found", EDIT_NOT_FOUND_MESSAGE);
  const txInput = { noteId: input.noteId.toLowerCase(), eventId: input.eventId.toLowerCase(), actor: input.actor };
  return runWithRetry(() => deps.db.transaction(tx => revertReferenceEventInTx(tx, txInput)));
}

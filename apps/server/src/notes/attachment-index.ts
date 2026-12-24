import { and, asc, gt, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { noteSearchState } from "../db/schema.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import type { BackfillLogger } from "./search-index.js";
import { syncNoteAttachmentIndexInTx, type AttachmentIndexHooks } from "./tx/attachment-index.js";

export { SEARCH_INDEX_ATTACHMENTS_NOTE_MAX, SEARCH_INDEX_ATTACHMENT_ROWS_MAX, syncNoteAttachmentIndexInTx, type AttachmentIndexHooks } from "./tx/attachment-index.js";

export const ATTACHMENT_INDEX_SYNC_INTERVAL_MS = 15_000;
const CANDIDATE_BATCH = 100;

export interface AttachmentIndexSyncResult {
  notes: number;
  rows: number;
  failed: number;
}

/** One transaction per note. The keyset only moves forward, so a note is tried at most once per run: one that fails, or turns dirty again behind the cursor, waits for the next run. */
export async function runAttachmentIndexSync(
  db: Db,
  log: BackfillLogger,
  opts: { signal?: AbortSignal; batch?: number; hooks?: AttachmentIndexHooks } = {},
): Promise<AttachmentIndexSyncResult> {
  const batch = opts.batch ?? CANDIDATE_BATCH;
  const result: AttachmentIndexSyncResult = { notes: 0, rows: 0, failed: 0 };
  let after: string | null = null;
  for (;;) {
    if (opts.signal?.aborted) return result;
    const page = await db
      .select({ noteId: noteSearchState.noteId })
      .from(noteSearchState)
      // Same predicate as the partial index `note_search_state_dirty_idx`.
      .where(and(sql`${noteSearchState.attachmentsDirty}`, after === null ? undefined : gt(noteSearchState.noteId, after)))
      .orderBy(asc(noteSearchState.noteId))
      .limit(batch);
    if (page.length === 0) return result;
    for (const { noteId } of page) {
      if (opts.signal?.aborted) return result;
      after = noteId;
      try {
        const r = await db.transaction(tx => syncNoteAttachmentIndexInTx(tx, noteId, opts.hooks));
        if (r.outcome === "synced") {
          result.notes += 1;
          result.rows += r.rows;
        }
      } catch (err) {
        result.failed += 1;
        log.warn({ ...errorSummaryFields(err), noteId }, "attachment index sync: one note failed (kept dirty, retried next run)");
      }
    }
  }
}

/** stop() resolves once the run in flight has finished its current note, so shutdown can wait for its transaction. */
export function startAttachmentIndexSync(
  db: Db,
  log: BackfillLogger,
  opts: { intervalMs?: number; hooks?: AttachmentIndexHooks; afterRunForTest?: (r: AttachmentIndexSyncResult) => void | Promise<void> } = {},
): { stop(): Promise<void> } {
  const abort = new AbortController();
  let current: Promise<void> | null = null;
  const run = (): void => {
    if (current !== null || abort.signal.aborted) return;
    current = (async () => {
      try {
        const r = await runAttachmentIndexSync(db, log, { signal: abort.signal, hooks: opts.hooks });
        await opts.afterRunForTest?.(r);
      } catch (err) {
        try {
          log.warn(errorSummaryFields(err), "attachment index sync run failed");
        } catch {
          /* logger threw: nowhere to log */
        }
      }
    })().finally(() => {
      current = null;
    });
  };
  run();
  const timer = setInterval(run, opts.intervalMs ?? ATTACHMENT_INDEX_SYNC_INTERVAL_MS);
  timer.unref();
  return {
    async stop(): Promise<void> {
      abort.abort();
      clearInterval(timer);
      await current;
    },
  };
}

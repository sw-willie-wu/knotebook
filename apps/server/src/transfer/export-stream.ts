/**
 * Directories first, then notes in full-path code-unit order, the manifest last; batches of
 * 50. Each batch: checkpoint (token row still there + user gate) → re-query the batch with the
 * same visibility and scope (gone or out of scope → `skipped: gone`) → build and write entries
 * (with backpressure), yield → one INSERT of bases. A failed checkpoint or base insert aborts.
 * Abort = `writer.abort()` + `reply.raw.destroy()`: while packing nothing has been sent yet, so
 * the client gets an empty reply; while sending, the connection ends short of the
 * `content-length`. Client disconnect is detected on `reply.raw`'s close, not `request.raw`
 * (see `routes/ai.ts`). The outcome is fixed at the moment of decision: abort sets `aborted` before
 * destroy, `done` is set when `finish()` resolves, and the close handler sets `client_closed`
 * only if no outcome is set and `!writableFinished`, otherwise it only aborts (idempotent).
 * Packing goes to a temp file and sends afterwards: a client that never reads then costs only its own
 * connection and one file, and the packing slot is freed first. The person's count is held until the send ends,
 * so the files on disk per person stay bounded.
 * finally: delete the temp file → release the ticket → `onExportEnd` → prune bases only on `done` → one info log
 * line (counts and ids only, never titles, paths, tokens or content).
 */
import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setImmediate as setImmediateP } from "node:timers/promises";
import { eq } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyReply } from "fastify";
import type { KnowledgeFieldView } from "@knotebook/shared";
import type { UserGate } from "../auth/session.js";
import type { BulkRange } from "../auth/transfer-token.js";
import type { Db } from "../db/index.js";
import { transferTokens } from "../db/schema.js";
import { pgErrorSummary } from "../db/pg-errors.js";
import { TRANSFER_WRITE_BODY_LIMIT } from "../http/body-limits.js";
import { loadKnowledgeFieldView } from "../knowledge/fields/queries.js";
import { KNOWLEDGE_FIELDS_OUTLINE_BUDGET, knowledgeFieldsForModel } from "../mcp/knowledge-fields-output.js";
import { referenceForModel, type ReferenceForModel } from "../mcp/tools/list-note-references.js";
import { ParserBusyError } from "../notes/editing/parse-core.js";
import { listReferencesForNotes } from "../references/queries.js";
import { insertBases, pruneBases, type TransferBaseInsert } from "./bases.js";
import { buildNoteFile, type NoteFile, type NoteFileDeps } from "./note-file.js";
import type { Layout, LayoutFolder, LayoutGroup } from "./paths.js";
import { inRangeIds, visibleNotes, type RangeNoteRow } from "./range.js";
import { sendFile } from "./export-send.js";
import { TarAbortError, TarGzWriter } from "./tar.js";

export const TRANSFER_EXPORT_MAX_NOTES = 3000;
export const EXPORT_BATCH = 50;
export const EXPORT_BUSY_RETRY_AFTER_S = 30;
/** The `knowledgeFieldSets` key of personal notes, own or shared; a group note's key is its group id. */
export const PERSONAL_FIELD_SET = "personal";
/**
 * Serialized bytes of all notes' `references` in one manifest, which is built in memory. 3000 notes with 20 references of
 * about 300 bytes each come to about 18 MB, already far beyond real use; crafted 2000-character links could reach about 1 GB.
 */
export const MANIFEST_REFERENCES_BUDGET = 32 * 1024 * 1024;

export const EXPORT_TMP_DIR = join(tmpdir(), "knotebook-exports");

/** Startup: drop temp files a crashed process left behind, and make sure the directory exists. */
export async function cleanExportDir(dir: string = EXPORT_TMP_DIR): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

export type ExportOutcome = "done" | "aborted" | "client_closed" | "idle_timeout";

export interface ExportTestHooks {
  beforeBatch?(index: number): Promise<void>;
  afterNote?(noteId: string): Promise<void>;
  onExportEnd?(outcome: ExportOutcome): void;
  forceUnmergeable?(noteId: string): boolean;
  /** The message deliberately carries content, to catch a failed branch that logs the raw err. */
  forceFailNote?(noteId: string): string | undefined;
  onClientClose?(): void;
  beforeStream?(): Promise<void> | void;
  referencesBudget?: number;
}

export interface StreamExportParams {
  db: Db;
  gate: UserGate;
  log: FastifyBaseLogger;
  fileDeps: NoteFileDeps;
  reply: FastifyReply;
  userId: string;
  tokenId: string;
  parentTokenId: string;
  range: BulkRange;
  tree: { folders: LayoutFolder[]; groups: LayoutGroup[] };
  layout: Layout;
  site: string;
  exportedAt: Date;
  /** Frees the packing slot; called as soon as packing ends. */
  endPacking: () => void;
  /** Frees the person's count too; called when the send ends, whatever the outcome. */
  release: () => void;
  /** Directory for the temp file (default `EXPORT_TMP_DIR`). */
  tmpDir?: string;
  /** Send-phase idle limit: no progress for this long and the connection is cut. */
  idleMs: number;
  hooks?: ExportTestHooks;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
export function exportFileName(at: Date): string {
  const d = `${at.getUTCFullYear()}${pad2(at.getUTCMonth() + 1)}${pad2(at.getUTCDate())}`;
  const t = `${pad2(at.getUTCHours())}${pad2(at.getUTCMinutes())}${pad2(at.getUTCSeconds())}`;
  return `knotebook-${d}-${t}.tar.gz`;
}

export async function streamExport(p: StreamExportParams): Promise<void> {
  const started = Date.now();
  const raw = p.reply.raw;
  let outcome = null as ExportOutcome | null;
  const tmpDir = p.tmpDir ?? EXPORT_TMP_DIR;
  const tmpPath = join(tmpDir, `${randomUUID()}.tar.gz`);
  await mkdir(tmpDir, { recursive: true, mode: 0o700 }).catch(() => {});
  const file = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
  // Without this a full disk would end as a silent abort.
  file.on("error", err => p.log.warn({ code: (err as NodeJS.ErrnoException).code }, "export temp file write failed"));
  const writer = new TarGzWriter(file, { mtime: p.exportedAt });
  const onClose = () => {
    p.hooks?.onClientClose?.();
    if (outcome === null && !raw.writableFinished) outcome = "client_closed";
    writer.abort(new Error("client closed"));
  };
  raw.on("close", onClose);
  raw.on("error", () => {});
  if (raw.destroyed) onClose();
  const abortStream = () => {
    if (outcome === null) outcome = "aborted";
    writer.abort(new Error("export aborted"));
    raw.destroy();
  };

  // The token row still exists (revoking it or its parent cascades) and the user gate passes; expiry is deliberately not checked: it doesn't abort a stream already started.
  const stillAllowed = async (): Promise<boolean> => {
    const [tok] = await p.db.select({ id: transferTokens.id }).from(transferTokens).where(eq(transferTokens.id, p.tokenId)).limit(1);
    const g = tok === undefined ? null : await p.gate.checkUser(p.userId);
    return g !== null && g.status === "ok" && !g.user.mustChangePassword;
  };

  const order = [...p.layout.files.entries()].sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const manifestNotes: Array<{
    path: string; id: string; role: string; knowledgeFields: string; mergeable?: false; tooLargeToSend?: true;
    references: ReferenceForModel[]; referencesTruncated?: true;
  }> = [];
  let referenceBytes = 0;
  let referencesCut = false;
  // One settings lookup per space for the whole export. The same view writes the files and the manifest, so the two always agree.
  const fieldViews = new Map<string, KnowledgeFieldView>();
  const fieldViewOf = async (groupId: string | null): Promise<{ key: string; view: KnowledgeFieldView }> => {
    const key = groupId ?? PERSONAL_FIELD_SET;
    let view = fieldViews.get(key);
    if (view === undefined) {
      view = await loadKnowledgeFieldView(p.db, { groupId });
      fieldViews.set(key, view);
    }
    return { key, view };
  };
  const skipped: Array<{ id: string; reason: "gone" | "failed" | "busy" }> = [];
  let notMergeable = 0;
  let written = 0;
  try {
    for (const d of p.layout.dirs) await writer.addDir(d.path);
    for (let b = 0; b * EXPORT_BATCH < order.length; b++) {
      if (outcome !== null) break;
      await p.hooks?.beforeBatch?.(b);
      if (outcome !== null) break;
      if (!(await stillAllowed())) {
        abortStream();
        break;
      }
      const batch = order.slice(b * EXPORT_BATCH, (b + 1) * EXPORT_BATCH);
      const rows = await visibleNotes(p.db, p.userId, { ids: batch.map(([id]) => id) });
      const still = inRangeIds(rows, p.tree, p.range);
      const byId = new Map<string, RangeNoteRow>(rows.map(r => [r.id, r]));
      const references = referencesCut
        ? new Map<string, never[]>()
        : await listReferencesForNotes(p.db, p.userId, batch.flatMap(([id]) => (byId.has(id) && still.has(id) ? [id] : [])));
      const bases: TransferBaseInsert[] = [];
      for (const [id, path] of batch) {
        if (outcome !== null) break;
        const row = byId.get(id);
        if (row === undefined || !still.has(id)) {
          skipped.push({ id, reason: "gone" });
          continue;
        }
        let nf: NoteFile;
        let fieldSet: string;
        try {
          const failWith = p.hooks?.forceFailNote?.(id);
          if (failWith !== undefined) throw new Error(`${row.title} ${failWith}`);
          const fv = await fieldViewOf(row.groupId);
          fieldSet = fv.key;
          nf = await buildNoteFile(p.fileDeps, p.userId, row, fv.view, { forceUnmergeable: p.hooks?.forceUnmergeable?.(id) === true });
        } catch (err) {
          // Log counts only: the error text may carry a title or content. A busy worker is `busy`, distinct from `failed`, so the caller knows to retry that note later.
          skipped.push({ id, reason: err instanceof ParserBusyError ? "busy" : "failed" });
          continue;
        }
        await writer.addFile(path, nf.file);
        written++;
        bases.push(nf.base);
        if (!nf.mergeable) notMergeable++;
        let refs = referencesCut ? [] : (references.get(id.toLowerCase()) ?? []).map(referenceForModel);
        if (refs.length > 0) {
          const bytes = Buffer.byteLength(JSON.stringify(refs));
          if (referenceBytes + bytes > (p.hooks?.referencesBudget ?? MANIFEST_REFERENCES_BUDGET)) {
            referencesCut = true;
            refs = [];
          } else referenceBytes += bytes;
        }
        manifestNotes.push({
          path, id, role: row.role, knowledgeFields: fieldSet,
          ...(nf.mergeable ? {} : { mergeable: false as const }),
          ...(nf.file.length > TRANSFER_WRITE_BODY_LIMIT ? { tooLargeToSend: true as const } : {}),
          references: refs,
          ...(referencesCut ? { referencesTruncated: true as const } : {}),
        });
        await p.hooks?.afterNote?.(id);
        await setImmediateP();
      }
      if (outcome !== null) break;
      try {
        await insertBases(p.db, p.log, bases);
      } catch {
        abortStream();
        break;
      }
    }
    if (outcome === null) {
      const manifest = {
        knotebook: 1,
        exportedAt: p.exportedAt.toISOString(),
        site: p.site,
        range: p.range,
        folders: p.layout.dirs,
        notes: manifestNotes,
        knowledgeFieldSets: Object.fromEntries([...new Set(manifestNotes.map(n => n.knowledgeFields))].map(k => [k, knowledgeFieldsForModel(fieldViews.get(k)!, KNOWLEDGE_FIELDS_OUTLINE_BUDGET)])),
        skipped,
      };
      await writer.addFile(".knotebook/manifest.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"));
      await writer.finish();
      // Packing is over: free the slot before the (possibly slow) send.
      p.endPacking();
      raw.removeListener("close", onClose);
      await p.hooks?.beforeStream?.();
      if (raw.destroyed) {
        outcome = "client_closed";
      } else if (!(await stillAllowed())) {
        // The archive may have waited on disk for a long time: a revoked token or a blocked account gets nothing.
        abortStream();
      } else {
        const size = (await stat(tmpPath)).size;
        raw.writeHead(200, {
          "content-type": "application/gzip",
          "content-disposition": `attachment; filename="${exportFileName(p.exportedAt)}"`,
          "content-length": String(size),
          // hijack bypasses onSend, so the site-wide nosniff must be set here.
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        const sent = await sendFile(tmpPath, raw, p.idleMs);
        if (sent === "client_closed") p.hooks?.onClientClose?.();
        outcome = sent === "done" ? "done" : sent === "client_closed" ? "client_closed" : sent === "idle_timeout" ? "idle_timeout" : "aborted";
      }
    }
  } catch (err) {
    if (!(err instanceof TarAbortError)) {
      p.log.warn({ ...pgErrorSummary(err) }, "整包匯出中止");
      abortStream();
    }
  } finally {
    const final: ExportOutcome = outcome ?? "aborted";
    if (outcome === null) abortStream();
    raw.removeListener("close", onClose);
    writer.abort(new Error("export finished"));
    file.destroy();
    await rm(tmpPath, { force: true }).catch(() => {});
    // After the delete: the person's count is what bounds the temp files on disk.
    p.release();
    p.hooks?.onExportEnd?.(final);
    if (final === "done") pruneBases(p.db, p.log, p.userId, manifestNotes.map(n => n.id));
    p.log.info(
      { userId: p.userId, tokenId: p.parentTokenId, range: p.range, notes: written, skipped: skipped.length, notMergeable, bytes: writer.bytesOut, ms: Date.now() - started, outcome: final },
      "bulk transfer export",
    );
  }
}

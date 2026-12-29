import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { and, asc, eq, isNull } from "drizzle-orm";
import {
  EXPORTER_FORMATS,
  EXPORT_IR_VERSION,
  bindExportIrAssets,
  collectExportIrImageUploadIds,
  collectExportIrUploadIds,
  type ExportAssetMeta,
  type ExportCapabilitiesDto,
  type ExportDocumentIr,
  type ExporterFormat,
  type FrameScriptsPolicy,
} from "@knotebook/shared";
import type { CollabServer } from "../collab/server.js";
import type { Db } from "../db/index.js";
import { notes, siteSettings, uploads } from "../db/schema.js";
import type { ExporterService } from "../exporter/service.js";
import { sendError } from "../http/errors.js";
import { sendDocReadError } from "../http/parse-errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { readNoteExportIrBlocks, readNoteMarkdownForExport } from "../notes/editing/read.js";
import type { EditingRuntime } from "../notes/editing/runtime.js";
import { extractNoteUploadIds, formatExportMarkdown, rewriteMarkdownUploads, type ExportUploadRow } from "../notes/export/markdown.js";
import { ZipAbortError, ZipWriter } from "../notes/export/zip.js";
import { resolveRole, UUID_RE } from "../notes/service.js";
import type { SiteLimits } from "../site-limits/store.js";
import { exportQueueMessage } from "./transfer.js";
import { sendFile } from "../transfer/export-send.js";
import { ExportQueueError, type ExportQueue, type ExportTicket } from "../transfer/export-queue.js";
import { EXPORT_BUSY_RETRY_AFTER_S, EXPORT_TMP_DIR } from "../transfer/export-stream.js";
import { sanitizeTitle } from "../transfer/paths.js";
import { contentDisposition, uploadFilePath } from "../uploads/service.js";

export const NOTE_EXPORT_ZIP_MAX_BYTES = 256 * 1024 * 1024;
const EXPORT_IDLE_FALLBACK_MS = 60_000;

const EXPORTER_FORMAT_SET = new Set<string>(EXPORTER_FORMATS);

const exportQuerySchema = z.object({
  format: z.enum(["markdown", "markdown-zip", "ir", ...EXPORTER_FORMATS]),
}).strict();

export interface NoteExportRouteDeps {
  db: Db;
  collab?: CollabServer;
  editing?: EditingRuntime;
  siteLimits?: SiteLimits;
  limiters: { contentRead: FixedWindowLimiter };
  uploadsDir: string;
  exporter?: ExporterService;
  exportMaxZipBytes?: number;
  exportTmpDir?: string;
  /** Shared with bulk transfer; without it archives are not queued (unit setups only). */
  exportQueue?: ExportQueue;
}

export async function buildNoteExportIr(
  deps: Pick<NoteExportRouteDeps, "db" | "collab" | "uploadsDir">,
  editing: EditingRuntime,
  noteId: string,
  title: string,
  viewerId: string,
): Promise<{ ir: ExportDocumentIr; diskPaths: Map<string, string> }> {
  const [blocks, [settingsRow]] = await Promise.all([
    readNoteExportIrBlocks({ db: deps.db, collab: deps.collab }, editing, noteId, viewerId),
    deps.db.select({ frameScripts: siteSettings.frameScripts }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1),
  ]);
  const frameScripts = (settingsRow?.frameScripts as FrameScriptsPolicy | undefined) ?? "off";
  const referencedIds = new Set(collectExportIrUploadIds(blocks));
  const assets: ExportAssetMeta[] = [];
  const diskPaths = new Map<string, string>();
  const ownedIds = new Set<string>();

  if (referencedIds.size > 0) {
    const rows = await deps.db
      .select({ id: uploads.id, mime: uploads.mime, fileName: uploads.fileName })
      .from(uploads)
      .where(eq(uploads.noteId, noteId))
      .orderBy(asc(uploads.createdAt), asc(uploads.id));

    for (const row of rows) {
      const lowerId = row.id.toLowerCase();
      if (!referencedIds.has(lowerId)) continue;
      const filePath = uploadFilePath(deps.uploadsDir, row.id);
      let fileSize: number;
      try {
        const st = await stat(filePath);
        if (!st.isFile()) continue;
        fileSize = st.size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      ownedIds.add(lowerId);
      diskPaths.set(lowerId, filePath);
      assets.push({ id: lowerId, mime: row.mime, fileName: row.fileName ?? "", size: fileSize });
    }
  }

  bindExportIrAssets(blocks, ownedIds);
  return {
    ir: {
      schema_version: EXPORT_IR_VERSION,
      title,
      exportedAt: new Date().toISOString(),
      frameScripts,
      blocks,
      assets,
    },
    diskPaths,
  };
}

/** Register from notesRoutes so these routes share its encapsulation context. Cookie-only, read-only, no presence or shownLinks side effects. */
export function noteExportRoutes(deps: NoteExportRouteDeps) {
  const maxZipBytes = deps.exportMaxZipBytes ?? NOTE_EXPORT_ZIP_MAX_BYTES;
  const tmpDir = deps.exportTmpDir ?? EXPORT_TMP_DIR;

  return async function register(app: FastifyInstance): Promise<void> {
    app.get("/api/notes/export-capabilities", { preHandler: app.authenticate }, async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return reply.send({ formats: deps.exporter ? deps.exporter.availableFormats() : [] } satisfies ExportCapabilitiesDto);
    });

    if (!deps.collab || !deps.editing) return;
    const collab = deps.collab;
    const editing = deps.editing;

    // `exposeHeadRoute: false`: a HEAD would build the archive and take a queue slot.
    app.get("/api/notes/:id/export", { preHandler: app.authenticate, exposeHeadRoute: false }, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (!UUID_RE.test(id)) return sendError(reply, 404, "not_found", "No note with that id.");
      const q = exportQuerySchema.safeParse(request.query ?? {});
      if (!q.success) return sendError(reply, 400, "invalid_body", "Invalid export format.");

      const userId = request.user!.id;
      const role = await resolveRole(deps.db, userId, id);
      if (role === "none") return sendError(reply, 404, "not_found", "No note with that id.");

      const [note] = await deps.db
        .select({ title: notes.title })
        .from(notes)
        .where(and(eq(notes.id, id), isNull(notes.deletedAt)))
        .limit(1);
      if (!note) return sendError(reply, 404, "not_found", "No note with that id.");

      if (!deps.limiters.contentRead.consume(userId)) {
        return sendError(reply, 429, "too_many_requests", "Too many reads. Wait a moment and try again.");
      }

      if (q.data.format === "ir") {
        let ir: ExportDocumentIr;
        try {
          ({ ir } = await buildNoteExportIr({ db: deps.db, collab, uploadsDir: deps.uploadsDir }, editing, id, note.title, userId));
        } catch (err) {
          const sent = sendDocReadError(reply, err);
          if (sent) return sent;
          throw err;
        }
        reply
          .header("x-content-type-options", "nosniff")
          .header("cache-control", "no-store");
        return reply.send(ir);
      }

      const baseName = sanitizeTitle(note.title);

      if (EXPORTER_FORMAT_SET.has(q.data.format)) {
        const pluginFmt = q.data.format as ExporterFormat;
        const exporter = deps.exporter;
        const available = exporter ? exporter.availableFormats() : [];
        if (!exporter || !available.includes(pluginFmt)) {
          return sendError(reply, 503, "exporter_unavailable", "Document export plugin is not available for this format.");
        }

        // Watch client disconnect from the start so an abort during IR assembly does not launch a conversion.
        const ac = new AbortController();
        const onClientClose = () => ac.abort();
        reply.raw.once("close", onClientClose);
        let ticket: ExportTicket | null = null;
        const bundleZipPath = join(tmpDir, `${randomUUID()}.bundle.zip`);
        const outputPath = join(tmpDir, `${randomUUID()}.${pluginFmt}`);

        try {
          let ir: ExportDocumentIr;
          let diskPaths: Map<string, string>;
          try {
            ({ ir, diskPaths } = await buildNoteExportIr({ db: deps.db, collab, uploadsDir: deps.uploadsDir }, editing, id, note.title, userId));
          } catch (err) {
            const sent = sendDocReadError(reply, err);
            if (sent) return sent;
            throw err;
          }

          if (ac.signal.aborted) {
            reply.hijack();
            return reply;
          }

          // Word and PDF only embed drawn images; videos, audio and file attachments only print their names.
          const drawnImageIds = new Set(collectExportIrImageUploadIds(ir.blocks));
          const packedAssets = ir.assets.filter(a => drawnImageIds.has(a.id.toLowerCase()) && a.mime.toLowerCase().startsWith("image/"));

          const sidecar = exporter.snapshot().sidecar;
          const bodyCap = Math.min(maxZipBytes, sidecar?.maxBodyBytes ?? maxZipBytes);
          const assetCap = sidecar?.maxAssets ?? 200;
          if (packedAssets.length > assetCap) {
            return sendError(reply, 413, "export_too_large", "This note has too many images to export at once.");
          }
          let totalAssetBytes = 0;
          for (const a of packedAssets) {
            totalAssetBytes += a.size;
            if (totalAssetBytes > bodyCap) {
              return sendError(reply, 413, "export_too_large", "This note's images are too large to export in one document.");
            }
          }

          if (deps.exportQueue) {
            try {
              ticket = await deps.exportQueue.acquire(userId, ac.signal);
            } catch (err) {
              if (!(err instanceof ExportQueueError)) throw err;
              if (err.reason === "aborted") {
                reply.hijack();
                return reply;
              }
              reply.header("retry-after", String(EXPORT_BUSY_RETRY_AFTER_S));
              return sendError(reply, 429, "too_many_requests", exportQueueMessage[err.reason]);
            }
          }

          await mkdir(tmpDir, { recursive: true, mode: 0o700 }).catch(() => {});
          let out: WriteStream | null = null;
          try {
            out = createWriteStream(bundleZipPath, { flags: "wx", mode: 0o600 });
            const writer = new ZipWriter(out, { signal: ac.signal });
            await writer.addBuffer("document.json", Buffer.from(JSON.stringify(ir), "utf8"));
            for (const a of packedAssets) {
              const fp = diskPaths.get(a.id.toLowerCase());
              if (fp) await writer.addFile(`assets/${a.id.toLowerCase()}`, fp);
            }
            await writer.finish();
          } catch (err) {
            if (out && !out.destroyed) out.destroy();
            if (err instanceof ZipAbortError) {
              reply.hijack();
              return reply;
            }
            throw err;
          }
          // Free the site-wide packing slot as soon as the bundle is written; conversions are limited separately.
          ticket?.endPacking();

          const zipSize = (await stat(bundleZipPath)).size;
          if (zipSize > bodyCap) {
            return sendError(reply, 413, "export_too_large", "This note is too large to export in one document.");
          }
          if (ac.signal.aborted) {
            reply.hijack();
            return reply;
          }

          const outcome = await exporter.exportBundle(pluginFmt, bundleZipPath, outputPath, ac.signal);
          if (outcome.kind === "aborted") {
            reply.hijack();
            reply.raw.destroy();
            return reply;
          }
          if (outcome.kind === "busy") {
            reply.header("retry-after", String(outcome.retryAfterSec));
            return sendError(reply, 503, "server_busy", "The document export plugin is busy. Try again in a moment.");
          }
          if (outcome.kind === "too_large") {
            return sendError(reply, 413, "export_too_large", "This note is too large to export in one document.");
          }
          if (outcome.kind === "unsupported_format" || outcome.kind === "unauthorized") {
            return sendError(reply, 503, "exporter_unavailable", "Document export plugin is not available for this format.");
          }
          if (outcome.kind !== "ok") {
            return sendError(reply, 502, "export_failed", outcome.message);
          }

          reply.hijack();
          reply.raw.writeHead(200, {
            "content-type": outcome.contentType,
            "content-disposition": contentDisposition("attachment", `${baseName}.${pluginFmt}`),
            "content-length": String(outcome.size),
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          });
          const idleMs = deps.siteLimits ? deps.siteLimits.get("exportIdleMs") : EXPORT_IDLE_FALLBACK_MS;
          await sendFile(outputPath, reply.raw, idleMs);
        } finally {
          reply.raw.removeListener("close", onClientClose);
          await rm(bundleZipPath, { force: true }).catch(() => {});
          await rm(outputPath, { force: true }).catch(() => {});
          ticket?.release();
        }
        return reply;
      }

      let bodyMarkdown: string;
      try {
        bodyMarkdown = await readNoteMarkdownForExport({ db: deps.db, collab }, editing, id, userId);
      } catch (err) {
        const sent = sendDocReadError(reply, err);
        if (sent) return sent;
        throw err;
      }

      const fullMarkdown = formatExportMarkdown(note.title, bodyMarkdown);

      if (q.data.format === "markdown") {
        const buf = Buffer.from(fullMarkdown, "utf8");
        reply
          .header("content-type", "text/markdown; charset=utf-8")
          .header("content-disposition", contentDisposition("attachment", `${baseName}.md`))
          .header("x-content-type-options", "nosniff")
          .header("cache-control", "no-store");
        return reply.send(buf);
      }

      // Only uploads owned by this note are eligible, matching the public-page boundary.
      const referencedIds = new Set(extractNoteUploadIds(fullMarkdown));
      const available: Array<ExportUploadRow & { path: string; diskSize: number }> = [];
      let totalAttachmentBytes = 0;

      if (referencedIds.size > 0) {
        const rows = await deps.db
          .select({ id: uploads.id, mime: uploads.mime, fileName: uploads.fileName })
          .from(uploads)
          .where(eq(uploads.noteId, id))
          .orderBy(asc(uploads.createdAt), asc(uploads.id));

        for (const row of rows) {
          if (!referencedIds.has(row.id.toLowerCase())) continue;
          const filePath = uploadFilePath(deps.uploadsDir, row.id);
          let fileSize: number;
          try {
            const st = await stat(filePath);
            if (!st.isFile()) continue;
            fileSize = st.size;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw err;
          }
          totalAttachmentBytes += fileSize;
          if (totalAttachmentBytes > maxZipBytes) {
            return sendError(reply, 413, "export_too_large", "This note's attachments are too large to export in one archive.");
          }
          available.push({ id: row.id, mime: row.mime, fileName: row.fileName, path: filePath, diskSize: fileSize });
        }
      }

      const { markdown: rewrittenMarkdown, assets } = rewriteMarkdownUploads(fullMarkdown, available);
      const pathById = new Map(available.map(a => [a.id.toLowerCase(), a.path]));

      // Archives share the bulk-transfer queue so temp files on disk stay bounded per person and site-wide.
      let ticket: ExportTicket | null = null;
      if (deps.exportQueue) {
        const waitAbort = new AbortController();
        const onWaitClose = () => waitAbort.abort();
        reply.raw.once("close", onWaitClose);
        try {
          ticket = await deps.exportQueue.acquire(userId, waitAbort.signal);
        } catch (err) {
          if (!(err instanceof ExportQueueError)) throw err;
          if (err.reason === "aborted") {
            reply.hijack();
            return reply;
          }
          reply.header("retry-after", String(EXPORT_BUSY_RETRY_AFTER_S));
          return sendError(reply, 429, "too_many_requests", exportQueueMessage[err.reason]);
        } finally {
          reply.raw.removeListener("close", onWaitClose);
        }
      }

      const tmpPath = join(tmpDir, `${randomUUID()}.zip`);
      try {
        await mkdir(tmpDir, { recursive: true, mode: 0o700 }).catch(() => {});
        const packAbort = new AbortController();
        const onPackClose = () => packAbort.abort();
        reply.raw.once("close", onPackClose);
        let out: WriteStream | null = null;
        try {
          out = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
          const writer = new ZipWriter(out, { signal: packAbort.signal });
          await writer.addBuffer(`${baseName}.md`, Buffer.from(rewrittenMarkdown, "utf8"));
          for (const asset of assets) {
            const filePath = pathById.get(asset.uploadId.toLowerCase());
            if (!filePath) continue;
            await writer.addFile(`assets/${asset.assetName}`, filePath);
          }
          await writer.finish();
        } catch (err) {
          // Close the descriptor before the finally below removes the file.
          if (out && !out.destroyed) out.destroy();
          if (err instanceof ZipAbortError) {
            reply.hijack();
            return reply;
          }
          throw err;
        } finally {
          reply.raw.removeListener("close", onPackClose);
        }
        ticket?.endPacking();

        const zipSize = (await stat(tmpPath)).size;
        reply.hijack();
        // hijack bypasses Fastify onSend hooks, so security headers must be set explicitly here.
        reply.raw.writeHead(200, {
          "content-type": "application/zip",
          "content-disposition": contentDisposition("attachment", `${baseName}.zip`),
          "content-length": String(zipSize),
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        const idleMs = deps.siteLimits ? deps.siteLimits.get("exportIdleMs") : EXPORT_IDLE_FALLBACK_MS;
        await sendFile(tmpPath, reply.raw, idleMs);
      } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
        ticket?.release();
      }
      return reply;
    });
  };
}

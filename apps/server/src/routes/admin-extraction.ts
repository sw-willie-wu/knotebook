import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import type { ExtractionStatusDto, RerecognizeResponseDto } from "@knotebook/shared";
import { sendInvalidBody } from "../auth/admin-provider-input.js";
import { SITE_SETTINGS_MISSING_MESSAGE } from "../auth/tx/admin-site-settings.js";
import type { Db } from "../db/index.js";
import { siteSettings } from "../db/schema.js";
import { extractionCounts, rerecognizeCounts } from "../extraction/admin-queries.js";
import { abandonAfterMs } from "../extraction/effective-limit.js";
import type { HealthSnapshot } from "../extraction/health.js";
import { readOcrMode, type AttachmentOcrMode } from "../extraction/settings.js";
import type { ExtractionService } from "../extraction/sweep.js";
import { queueRerecognizeInTx } from "../extraction/tx/rerecognize.js";
import { sendError } from "../http/errors.js";
import type { SiteLimits } from "../site-limits/store.js";

// `model` stays reserved in the column's CHECK but can't be chosen yet.
const patchSchema = z.object({ ocrMode: z.enum(["off", "sidecar"]) }).strict();

const effectiveOcr = (mode: AttachmentOcrMode, health: HealthSnapshot): ExtractionStatusDto["effectiveOcr"] =>
  mode === "sidecar" && health.capabilities?.ocr === true ? "sidecar" : "off";

export function adminExtractionRoutes(deps: { db: Db; siteLimits: SiteLimits; extraction: Pick<ExtractionService, "status" | "kick"> }) {
  async function body(): Promise<ExtractionStatusDto> {
    const health = deps.extraction.status();
    const { tool, capabilities, maxBodyBytes } = health;
    const ocrMode = await readOcrMode(deps.db);
    return {
      status: health.status,
      checkedAt: health.checkedAt?.toISOString() ?? null,
      sidecar:
        tool === null || capabilities === null || maxBodyBytes === null
          ? null
          : {
              release: tool.release,
              extractorVersion: tool.extractor_version,
              flavor: tool.flavor,
              ocr: capabilities.ocr,
              render: capabilities.render,
              formats: capabilities.formats,
              maxBodyBytes,
            },
      ocrMode,
      effectiveOcr: effectiveOcr(ocrMode, health),
      counts: await extractionCounts(deps.db, capabilities?.formats ?? null),
      rerecognize: await rerecognizeCounts(deps.db, abandonAfterMs(deps.siteLimits, health)),
    };
  }

  return async function register(app: FastifyInstance): Promise<void> {
    app.get("/api/admin/extraction", { preHandler: app.requireAdmin }, async (_request, reply) => reply.send(await body()));

    app.patch("/api/admin/extraction", { preHandler: app.requireAdmin }, async (request, reply) => {
      const parsed = patchSchema.safeParse(request.body);
      if (!parsed.success) return sendInvalidBody(reply, parsed.error);
      const updated = await deps.db
        .update(siteSettings)
        .set({ attachmentOcrMode: parsed.data.ocrMode, updatedAt: sql`now()` })
        .where(eq(siteSettings.singleton, true))
        .returning({ singleton: siteSettings.singleton });
      if (updated.length === 0) {
        request.log.error({ table: "site_settings" }, SITE_SETTINGS_MISSING_MESSAGE);
        return sendError(reply, 500, "internal", "Internal server error.");
      }
      return reply.send(await body());
    });

    app.post("/api/admin/extraction/rerecognize", { preHandler: app.requireAdmin }, async (request, reply) => {
      const health = deps.extraction.status();
      if (effectiveOcr(await readOcrMode(deps.db), health) !== "sidecar") {
        return sendError(reply, 409, "ocr_unavailable", "OCR is off, or the extractor image has no OCR.");
      }
      const abandonAfter = abandonAfterMs(deps.siteLimits, health);
      const queued = await deps.db.transaction(tx => queueRerecognizeInTx(tx, abandonAfter));
      // No general admin action log exists; site_limit_changes is for site limits only.
      request.log.info({ userId: request.user!.id, queued }, "extraction: queued files to recognise scanned pages again");
      if (queued > 0) deps.extraction.kick();
      return reply.send({ queued } satisfies RerecognizeResponseDto);
    });
  };
}

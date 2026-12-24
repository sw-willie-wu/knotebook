import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { FRAME_SCRIPTS_POLICIES, type ContentSettingsDto, type FrameScriptsPolicy } from "@knotebook/shared";
import { sendInvalidBody } from "../auth/admin-provider-input.js";
import { SITE_SETTINGS_MISSING_MESSAGE, updateFrameScriptsInTx } from "../auth/tx/admin-site-settings.js";
import type { Db } from "../db/index.js";
import { siteSettings } from "../db/schema.js";
import { sendError } from "../http/errors.js";
import { TxAbort } from "../http/tx-abort.js";

const contentPatchSchema = z.object({ frameScripts: z.enum(FRAME_SCRIPTS_POLICIES) }).strict();

export function adminContentRoutes(deps: { db: Db }) {
  return async function register(app: FastifyInstance): Promise<void> {
    app.get("/api/admin/content-settings", { preHandler: app.requireAdmin }, async (request, reply) => {
      const [row] = await deps.db.select({ frameScripts: siteSettings.frameScripts }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
      if (!row) {
        request.log.error({ table: "site_settings" }, SITE_SETTINGS_MISSING_MESSAGE);
        return sendError(reply, 500, "internal", "Internal server error.");
      }
      return reply.send({ frameScripts: row.frameScripts as FrameScriptsPolicy } satisfies ContentSettingsDto);
    });

    app.patch("/api/admin/content-settings", { preHandler: app.requireAdmin }, async (request, reply) => {
      const parsed = contentPatchSchema.safeParse(request.body);
      if (!parsed.success) return sendInvalidBody(reply, parsed.error);
      let result: ContentSettingsDto;
      try {
        result = await deps.db.transaction(tx => updateFrameScriptsInTx(tx, parsed.data));
      } catch (err) {
        if (err instanceof TxAbort) {
          if (err.status === 500) request.log.error({ table: "site_settings" }, err.message);
          return sendError(reply, err.status, err.errCode, err.message);
        }
        throw err;
      }
      return reply.send(result);
    });
  };
}

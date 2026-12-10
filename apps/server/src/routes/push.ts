// Session only: a Bearer token never manages browser subscriptions.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { PUSH_LOCALES, type PushSettingsDto, type PushSubscriptionResultDto } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { isForeignKeyViolation } from "../db/pg-errors.js";
import { sendError } from "../http/errors.js";
import type { PushService } from "../push/service.js";
import { readAgentNotifications, syncPushSubscription, writeAgentNotifications } from "../push/subscriptions.js";

const settingsBodySchema = z.object({ agentNotifications: z.boolean() }).strict();

// A P-256 public key is 65 bytes and the auth secret 16; the string length pins the canonical unpadded base64url form.
const base64urlBytes = (bytes: number, chars: number) =>
  z.string().length(chars).regex(/^[A-Za-z0-9_-]+$/).refine(s => Buffer.from(s, "base64url").length === bytes);

const subscriptionBodySchema = z
  .object({
    endpoint: z.string().min(1),
    keys: z.object({ p256dh: base64urlBytes(65, 87), auth: base64urlBytes(16, 22) }).strict().optional(),
    locale: z.enum(PUSH_LOCALES),
    enabled: z.boolean(),
  })
  .strict()
  .refine(b => !b.enabled || b.keys !== undefined);

export function pushRoutes(deps: { db: Db; push?: PushService }) {
  return async function register(app: FastifyInstance): Promise<void> {
    const settingsOf = async (userId: string): Promise<PushSettingsDto> => ({
      available: deps.push !== undefined,
      publicKey: deps.push ? await deps.push.publicKey() : null,
      agentNotifications: await readAgentNotifications(deps.db, userId),
    });

    app.get("/api/push/settings", { preHandler: app.authenticate }, async (request, reply) => {
      return reply.send(await settingsOf(request.user!.id));
    });

    app.patch("/api/push/settings", { preHandler: app.authenticate }, async (request, reply) => {
      const body = settingsBodySchema.safeParse(request.body);
      if (!body.success) return sendError(reply, 400, "invalid_body", "Invalid request body.");
      await writeAgentNotifications(deps.db, request.user!.id, body.data.agentNotifications);
      return reply.send(await settingsOf(request.user!.id));
    });

    app.put("/api/push/subscription", { preHandler: app.authenticate }, async (request, reply) => {
      const body = subscriptionBodySchema.safeParse(request.body);
      if (!body.success) return sendError(reply, 400, "invalid_body", "Invalid request body.");
      if (!deps.push) return sendError(reply, 404, "not_found", "Browser notifications are not available on this site.");
      // Removing a row never needs the host check: a stale endpoint must stay deletable.
      if (body.data.enabled && !deps.push.endpointAllowed(body.data.endpoint)) {
        return sendError(reply, 400, "bad_request", "This push service is not supported.");
      }
      try {
        const result = await syncPushSubscription(deps.db, { ...body.data, userId: request.user!.id, sessionId: request.sessionId! });
        return reply.send(result satisfies PushSubscriptionResultDto);
      } catch (err) {
        // The session row was deleted between authentication and the insert.
        if (isForeignKeyViolation(err)) return sendError(reply, 401, "unauthorized", "Not signed in.");
        throw err;
      }
    });
  };
}

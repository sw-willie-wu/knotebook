// Cookie-session only: no token, OAuth or MCP path reaches a user's saved actions. Every query is scoped to `user_id = $me`, so another user's id is the same 404 as a missing one.
import type { FastifyInstance, FastifyReply } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { INSTRUCTION_MAX_CODE_POINTS, PERSONAL_AI_ACTION_NAME_MAX, PERSONAL_AI_ACTIONS_MAX, type PersonalAiActionDto } from "@knotebook/shared";
import { normalizePersonalAiActionInstruction, normalizePersonalAiActionName } from "../ai/personal-actions.js";
import {
  createPersonalAiActionInTx,
  PERSONAL_AI_ACTION_COLUMNS,
  PERSONAL_AI_ACTION_ORDER,
  reorderPersonalAiActionsInTx,
} from "../ai/tx/personal-actions.js";
import type { Db } from "../db/index.js";
import { personalAiActions } from "../db/schema.js";
import { isLockTimeout, uniqueViolationConstraint } from "../db/pg-errors.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { UUID_RE } from "../notes/service.js";

const NOT_FOUND_MESSAGE = "No saved AI action with that id.";
const INVALID_BODY_MESSAGE = "Invalid request body.";
const INVALID_NAME_MESSAGE = `Names must be 1–${PERSONAL_AI_ACTION_NAME_MAX} characters, without control characters.`;
const INVALID_INSTRUCTION_MESSAGE = `Instructions must be 1–${INSTRUCTION_MAX_CODE_POINTS} characters, without control characters other than line breaks and tabs.`;
const LIMIT_MESSAGE = `You already have the maximum of ${PERSONAL_AI_ACTIONS_MAX} saved AI actions. Delete one first.`;
const NAME_TAKEN_MESSAGE = "You already have a saved AI action with that name.";
const CONFLICT_MESSAGE = "Your saved AI actions changed; reload them and try again.";
const SERVER_BUSY_MESSAGE = "The server is busy. Try again in a moment.";
const TOO_MANY_REQUESTS_MESSAGE = "Too many requests. Wait a moment and try again.";

const NAME_INDEX = "personal_ai_actions_user_name_idx";

// z.string() first: the validators assume a string.
const createBodySchema = z.object({ name: z.string(), instruction: z.string() }).strict();
const patchBodySchema = z
  .object({ name: z.string().optional(), instruction: z.string().optional() })
  .strict()
  .refine(b => b.name !== undefined || b.instruction !== undefined);
// Repeated ids pass here on purpose: they are a 409 conflict, like any list that isn't the caller's current set.
const orderBodySchema = z.object({ ids: z.array(z.string().regex(UUID_RE)).max(PERSONAL_AI_ACTIONS_MAX) }).strict();

export interface PersonalAiActionsRouteDeps {
  db: Db;
  limiters: { personalAiAction: FixedWindowLimiter };
  storageLockTimeoutMs: number;
}

export function personalAiActionsRoutes(deps: PersonalAiActionsRouteDeps) {
  return async function register(app: FastifyInstance): Promise<void> {
    const notFound = (reply: FastifyReply): FastifyReply => sendError(reply, 404, "not_found", NOT_FOUND_MESSAGE);
    const invalidBody = (reply: FastifyReply, message = INVALID_BODY_MESSAGE): FastifyReply => sendError(reply, 400, "invalid_body", message);
    const tooManyRequests = (reply: FastifyReply): FastifyReply => sendError(reply, 429, "too_many_requests", TOO_MANY_REQUESTS_MESSAGE);
    const nameTaken = (err: unknown): boolean => uniqueViolationConstraint(err) === NAME_INDEX;

    app.get("/api/ai/personal-actions", { preHandler: app.authenticate }, async (request, reply) => {
      const actions = await deps.db
        .select(PERSONAL_AI_ACTION_COLUMNS)
        .from(personalAiActions)
        .where(eq(personalAiActions.userId, request.user!.id))
        .orderBy(...PERSONAL_AI_ACTION_ORDER);
      return reply.send({ actions } satisfies { actions: PersonalAiActionDto[] });
    });

    app.post("/api/ai/personal-actions", { preHandler: app.authenticate }, async (request, reply) => {
      const user = request.user!;
      const body = createBodySchema.safeParse(request.body);
      if (!body.success) return invalidBody(reply);
      const name = normalizePersonalAiActionName(body.data.name);
      if (!name.ok) return invalidBody(reply, INVALID_NAME_MESSAGE);
      const instruction = normalizePersonalAiActionInstruction(body.data.instruction);
      if (!instruction.ok) return invalidBody(reply, INVALID_INSTRUCTION_MESSAGE);
      if (!deps.limiters.personalAiAction.consume(user.id)) return tooManyRequests(reply);

      const input = { name: name.name, instruction: instruction.instruction };
      let out;
      try {
        out = await deps.db.transaction(tx => createPersonalAiActionInTx(tx, user.id, input, deps.storageLockTimeoutMs));
      } catch (err) {
        if (isLockTimeout(err)) return sendError(reply, 409, "server_busy", SERVER_BUSY_MESSAGE);
        if (nameTaken(err)) return sendError(reply, 409, "ai_action_name_taken", NAME_TAKEN_MESSAGE);
        throw err;
      }
      if (out.kind === "limit") return sendError(reply, 409, "ai_action_limit", LIMIT_MESSAGE);
      return reply.code(201).send(out.action satisfies PersonalAiActionDto);
    });

    app.put("/api/ai/personal-actions/order", { preHandler: app.authenticate }, async (request, reply) => {
      const user = request.user!;
      const body = orderBodySchema.safeParse(request.body);
      if (!body.success) return invalidBody(reply);
      const ids = body.data.ids.map(id => id.toLowerCase());
      if (!deps.limiters.personalAiAction.consume(user.id)) return tooManyRequests(reply);

      let out;
      try {
        out = await deps.db.transaction(tx => reorderPersonalAiActionsInTx(tx, user.id, ids, deps.storageLockTimeoutMs));
      } catch (err) {
        if (isLockTimeout(err)) return sendError(reply, 409, "server_busy", SERVER_BUSY_MESSAGE);
        throw err;
      }
      if (out.kind === "conflict") return sendError(reply, 409, "conflict", CONFLICT_MESSAGE);
      return reply.send({ actions: out.actions } satisfies { actions: PersonalAiActionDto[] });
    });

    app.patch("/api/ai/personal-actions/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const { id: rawId } = request.params as { id: string };
      const user = request.user!;
      if (!UUID_RE.test(rawId)) return notFound(reply);
      const id = rawId.toLowerCase();
      const body = patchBodySchema.safeParse(request.body);
      if (!body.success) return invalidBody(reply);
      const patch: { name?: string; instruction?: string } = {};
      if (body.data.name !== undefined) {
        const name = normalizePersonalAiActionName(body.data.name);
        if (!name.ok) return invalidBody(reply, INVALID_NAME_MESSAGE);
        patch.name = name.name;
      }
      if (body.data.instruction !== undefined) {
        const instruction = normalizePersonalAiActionInstruction(body.data.instruction);
        if (!instruction.ok) return invalidBody(reply, INVALID_INSTRUCTION_MESSAGE);
        patch.instruction = instruction.instruction;
      }
      if (!deps.limiters.personalAiAction.consume(user.id)) return tooManyRequests(reply);

      let rows;
      try {
        rows = await deps.db
          .update(personalAiActions)
          .set(patch)
          .where(and(eq(personalAiActions.id, id), eq(personalAiActions.userId, user.id)))
          .returning(PERSONAL_AI_ACTION_COLUMNS);
      } catch (err) {
        if (nameTaken(err)) return sendError(reply, 409, "ai_action_name_taken", NAME_TAKEN_MESSAGE);
        throw err;
      }
      const [action] = rows;
      if (!action) return notFound(reply);
      return reply.send(action satisfies PersonalAiActionDto);
    });

    app.delete("/api/ai/personal-actions/:id", { preHandler: app.authenticate }, async (request, reply) => {
      const { id: rawId } = request.params as { id: string };
      const user = request.user!;
      if (!UUID_RE.test(rawId)) return notFound(reply);
      if (!deps.limiters.personalAiAction.consume(user.id)) return tooManyRequests(reply);
      const deleted = await deps.db
        .delete(personalAiActions)
        .where(and(eq(personalAiActions.id, rawId.toLowerCase()), eq(personalAiActions.userId, user.id)))
        .returning({ id: personalAiActions.id });
      if (deleted.length === 0) return notFound(reply);
      return reply.code(204).send();
    });
  };
}

import { z } from "zod";
import { agentLabelOfCaller } from "../auth/agent-label.js";
import { noNul } from "../notes/schemas.js";
import { resolveRole, UUID_RE } from "../notes/service.js";
import { REFERENCE_EDIT_FORBIDDEN_MESSAGE, TOO_MANY_WRITES_MESSAGE } from "../references/messages.js";
import type { ReferenceServiceDeps } from "../references/service.js";
import type { ReferenceActor } from "../references/tx/write.js";
import { NOTE_NOT_FOUND_MESSAGE } from "./note-read.js";
import { toolError, type ToolErrorResult } from "./tool-result.js";
import type { McpToolCtx } from "./context.js";

/** A new instance per field: a schema object shared by two fields is published as a `$ref` to the first. Same shape as `NOTE_ID`. */
export const referenceIdField = () => z.string().regex(UUID_RE).refine(noNul).transform(s => s.toLowerCase());

/**
 * Call after `requireWriteScope`, which charges `tokenWrite` before the role as REST does. The role comes before the `edit` limiter so a
 * refusal doesn't consume it, as in the REST routes; the service checks access again under the note lock. The not-found wording is the
 * one every MCP tool uses for an unreadable note.
 */
export async function authorizeReferenceWrite(ctx: McpToolCtx, noteId: string): Promise<ToolErrorResult | null> {
  const role = await resolveRole(ctx.db, ctx.userId, noteId);
  if (role === "none") return toolError("not_found", NOTE_NOT_FOUND_MESSAGE);
  if (role === "viewer") return toolError("forbidden", REFERENCE_EDIT_FORBIDDEN_MESSAGE);
  if (!ctx.limiters.edit.consume(ctx.userId)) return toolError("too_many_requests", TOO_MANY_WRITES_MESSAGE);
  return null;
}

export async function mcpReferenceActor(ctx: McpToolCtx): Promise<ReferenceActor> {
  return { userId: ctx.userId, tokenId: ctx.tokenId, agentLabel: await agentLabelOfCaller(ctx), source: "mcp" };
}

export function referenceServiceDeps(ctx: McpToolCtx): ReferenceServiceDeps {
  return { db: ctx.db, storageLockTimeoutMs: ctx.storageLockTimeoutMs, groupTestHook: ctx.groupTestHook };
}

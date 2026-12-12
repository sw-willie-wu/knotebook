import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NOTE_ID } from "../../notes/schemas.js";
import { removeReference } from "../../references/service.js";
import { authorizeReferenceWrite, mcpReferenceActor, referenceIdField, referenceServiceDeps } from "../reference-write.js";
import { toolError, toolResult } from "../tool-result.js";
import { requireWriteScope } from "../write-scope.js";
import type { McpToolCtx } from "../context.js";

export const REMOVE_NOTE_REFERENCE_DESCRIPTION =
  "Remove one reference from a note. This only takes the reference off this note: the note, file or link it points to is not " +
  "deleted, and the note's content doesn't change. Any reference on the note can be removed, including one you can't access. " +
  "Needs edit access to the note. A `reference_id` that isn't on this note answers not_found.";

export const removeNoteReferenceInput = {
  note_id: NOTE_ID.describe("The id of the note to remove the reference from."),
  reference_id: referenceIdField().describe("The reference's `referenceId`, from list_note_references."),
};

export const removeNoteReferenceOutput = { removed: z.literal(true) };

export async function removeNoteReferenceTool(args: { note_id: string; reference_id: string }, ctx: McpToolCtx): Promise<CallToolResult> {
  const denied = requireWriteScope(ctx);
  if (denied) return denied;
  const refused = await authorizeReferenceWrite(ctx, args.note_id);
  if (refused) return refused;
  const out = await removeReference(referenceServiceDeps(ctx), { noteId: args.note_id, referenceId: args.reference_id, actor: await mcpReferenceActor(ctx) });
  if (!out.ok) return toolError(out.code, out.message);
  return toolResult({ removed: true as const });
}

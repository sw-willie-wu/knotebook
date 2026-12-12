import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { NOTE_ID } from "../../notes/schemas.js";
import { addReferences } from "../../references/service.js";
import type { ReferenceTargetInput } from "../../references/tx/write.js";
import { authorizeReferenceWrite, mcpReferenceActor, referenceIdField, referenceServiceDeps } from "../reference-write.js";
import { toolError, toolResult } from "../tool-result.js";
import { UNDO_IN_APP } from "../write-messages.js";
import { requireWriteScope } from "../write-scope.js";
import type { McpToolCtx } from "../context.js";

const HEAD_1 =
  "Add a reference to a note: another note, or a file or link from the library of the note's space. It sits beside the note's " +
  "content, which doesn't change. Pass exactly one of `target_note_id` (another note in the same space that you can read) and " +
  "`space_item_id` (an `itemId` from list_space_items; only the space's library members can add these). A target that doesn't " +
  "meet these conditions answers not_found. Needs edit access to the note. If the note already references it, nothing is added " +
  "or recorded and `alreadyReferenced` is true.";
// Only with collab: the edits list and the revert route are registered only then (`noteContentRoutes`).
const RECORDED = `Adding it is recorded in the note's history: a person who can edit the note ${UNDO_IN_APP}`;
const HEAD_2 = "For a web link, use add_link_reference.";
const UPLOAD_TOKEN =
  "To add a file that isn't in the library, or if you aren't a library member, upload it: create_transfer_token with purpose " +
  "`space_file_upload` gives a curl command that stores the file in the library and adds the reference. Without a shell to run it, " +
  "ask the user to upload the file in the note's References panel.";
const UPLOAD_SESSION =
  "No tool on this connection uploads a file: to add a file that isn't in the library, or if you aren't a library member, ask the " +
  "user to upload it in the note's References panel.";

export function addNoteReferenceDescription(token: boolean, canRead: boolean): string {
  return [HEAD_1, ...(canRead ? [RECORDED] : []), HEAD_2, token ? UPLOAD_TOKEN : UPLOAD_SESSION].join(" ");
}

export const ANR_TARGET_NOTE_DESCRIBE = "The id of the note to reference. Give this or `space_item_id`, not both.";
export const ANR_SPACE_ITEM_DESCRIBE = "The `itemId` of the library file or link to reference. Give this or `target_note_id`, not both.";
export const ANR_ONE_TARGET_MESSAGE = "Pass exactly one of `target_note_id` and `space_item_id`.";

export const addNoteReferenceInput = {
  note_id: NOTE_ID.describe("The id of the note to add the reference to, as returned by list_notes or search_notes."),
  target_note_id: referenceIdField().optional().describe(ANR_TARGET_NOTE_DESCRIBE),
  space_item_id: referenceIdField().optional().describe(ANR_SPACE_ITEM_DESCRIBE),
};

export const ANR_REFERENCE_ID_DESCRIBE = "The reference's id, as list_note_references shows it; remove_note_reference takes it.";

export const addNoteReferenceOutput = {
  referenceId: z.string().describe(ANR_REFERENCE_ID_DESCRIBE),
  kind: z.enum(["note", "file", "link"]),
  alreadyReferenced: z.boolean(),
};

export async function addNoteReferenceTool(
  args: { note_id: string; target_note_id?: string; space_item_id?: string },
  ctx: McpToolCtx,
): Promise<CallToolResult> {
  const denied = requireWriteScope(ctx);
  if (denied) return denied;
  const refused = await authorizeReferenceWrite(ctx, args.note_id);
  if (refused) return refused;
  if ((args.target_note_id === undefined) === (args.space_item_id === undefined)) return toolError("invalid_body", ANR_ONE_TARGET_MESSAGE);

  const target: ReferenceTargetInput = args.target_note_id !== undefined
    ? { kind: "note", noteId: args.target_note_id }
    : { kind: "item", itemId: args.space_item_id! };
  const out = await addReferences(referenceServiceDeps(ctx), { noteId: args.note_id, actor: await mcpReferenceActor(ctx), targets: [target] });
  if (!out.ok) return toolError(out.code, out.message);
  const added = out.value.added[0];
  const { referenceId, kind } = (added ?? out.value.alreadyPresent[0])!;
  return toolResult({ referenceId, kind, alreadyReferenced: added === undefined });
}

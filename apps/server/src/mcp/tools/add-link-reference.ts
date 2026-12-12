import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { LINK_TITLE_MAX, LINK_URL_MAX } from "@knotebook/shared";
import { NOTE_ID } from "../../notes/schemas.js";
import { parseLinkInput } from "../../references/link-input.js";
import { addLinkReference } from "../../references/service.js";
import { authorizeReferenceWrite, mcpReferenceActor, referenceServiceDeps } from "../reference-write.js";
import { toolError, toolResult } from "../tool-result.js";
import { UNDO_IN_APP } from "../write-messages.js";
import { requireWriteScope } from "../write-scope.js";
import { ANR_REFERENCE_ID_DESCRIBE } from "./add-note-reference.js";
import type { McpToolCtx } from "../context.js";

const HEAD =
  "Add a web link to a note's references, beside its content, which doesn't change. The link goes into the library of the note's " +
  "space; if the library already has that address, that link is reused and keeps its title (`created` is false). If the note " +
  "already references it, nothing is added or recorded and `alreadyReferenced` is true.";
// Only with collab (edits list and revert route). Undo deletes only the reference row (`revertReferenceEventInTx`); a link this
// call put in the library stays there.
const RECORDED =
  `Adding it to the note is recorded in the note's history: a person who can edit the note ${UNDO_IN_APP} ` +
  "Undoing it takes it off this note but leaves it in the library.";
const TAIL =
  "Only the address and title are stored; the server never fetches the page. Needs edit access to the note, not library " +
  "membership. No tool here deletes a library item or changes a link's title; people do that on the space's library page.";

export function addLinkReferenceDescription(canRead: boolean): string {
  return [HEAD, ...(canRead ? [RECORDED] : []), TAIL].join(" ");
}

export const ALR_URL_DESCRIBE = `An http or https address, at most ${LINK_URL_MAX.toLocaleString("en-US")} characters.`;
export const ALR_TITLE_DESCRIBE = `A title, at most ${LINK_TITLE_MAX} characters; used only when the link is new to the library.`;

export const addLinkReferenceInput = {
  note_id: NOTE_ID.describe("The id of the note to add the link to, as returned by list_notes or search_notes."),
  url: z.string().describe(ALR_URL_DESCRIBE),
  title: z.string().optional().describe(ALR_TITLE_DESCRIBE),
};

export const addLinkReferenceOutput = {
  referenceId: z.string().describe(ANR_REFERENCE_ID_DESCRIBE),
  itemId: z.string().describe("The link's id in the space's library."),
  url: z.string().describe("The address as stored, after normalizing (for example a lowercase host)."),
  created: z.boolean().describe("True when this call added the link to the library."),
  alreadyReferenced: z.boolean(),
};

export async function addLinkReferenceTool(args: { note_id: string; url: string; title?: string }, ctx: McpToolCtx): Promise<CallToolResult> {
  const denied = requireWriteScope(ctx);
  if (denied) return denied;
  const refused = await authorizeReferenceWrite(ctx, args.note_id);
  if (refused) return refused;
  // After the limiter, as in the REST route, so the same bad request costs the same there and here.
  const link = parseLinkInput({ url: args.url, ...(args.title === undefined ? {} : { title: args.title }) });
  if (!link.ok) return toolError(link.code, link.message);
  const out = await addLinkReference(referenceServiceDeps(ctx), { noteId: args.note_id, url: link.url, title: link.title, actor: await mcpReferenceActor(ctx) });
  if (!out.ok) return toolError(out.code, out.message);
  return toolResult({
    referenceId: out.value.referenceId,
    itemId: out.value.itemId,
    url: link.url,
    created: out.value.created,
    alreadyReferenced: out.value.alreadyReferenced,
  });
}

import { and, eq } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { aiConversationReferences } from "../../db/schema.js";
import { readSpaceItemPart } from "../../extraction/read-text.js";
import type { McpToolCtx } from "../../mcp/context.js";
import { READ_RATE_LIMITED_MESSAGE } from "../../mcp/note-read.js";
import { toolError } from "../../mcp/tool-result.js";
import { attachmentReadResult } from "../../mcp/tools/read-note-attachment.js";
import { CONVERSATION_FILE_NOT_FOUND_MESSAGE } from "./strings.js";

/** `space_item_id` already checked as a UUID by the chat schema. `conversationId` must be a conversation of `ctx.userId`, checked by the caller: its user_id isn't compared here. */
export async function readConversationFile(
  ctx: McpToolCtx,
  conversationId: string | undefined,
  args: { space_item_id: string; section_id?: string; offset?: number },
): Promise<CallToolResult> {
  const attachmentText = ctx.attachmentText;
  if (attachmentText === null) throw new Error("read_note_attachment: no extractor is configured, so the tool should not be offered");
  const itemId = args.space_item_id.toLowerCase();
  if (conversationId === undefined) return toolError("not_found", CONVERSATION_FILE_NOT_FOUND_MESSAGE);
  const [ref] = await ctx.db
    .select({ id: aiConversationReferences.id })
    .from(aiConversationReferences)
    .where(and(eq(aiConversationReferences.conversationId, conversationId), eq(aiConversationReferences.targetItemId, itemId)))
    .limit(1);
  if (ref === undefined) return toolError("not_found", CONVERSATION_FILE_NOT_FOUND_MESSAGE);
  // After the reference check, so a file outside the conversation costs no read.
  if (!ctx.limiters.contentRead.consume(ctx.userId)) return toolError("too_many_requests", READ_RATE_LIMITED_MESSAGE);
  const opts = args.section_id === undefined ? {} : { sectionId: args.section_id };
  const r = await readSpaceItemPart(ctx.db, { userId: ctx.userId, itemId, via: "member" }, opts, attachmentText.formats());
  return attachmentReadResult(r, { idKey: "spaceItemId", offset: args.offset ?? 0, notFoundMessage: CONVERSATION_FILE_NOT_FOUND_MESSAGE });
}

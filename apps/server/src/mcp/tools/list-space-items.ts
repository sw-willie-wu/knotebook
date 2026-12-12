/**
 * Outside the collab gate and registered for every credential, with one description for both (it never names a token). Membership
 * is `isLibraryMember`, the rule behind the library page; unlike that page, a reader of the note who isn't a member is told so
 * (`forbidden`) instead of getting a not-found, because the note itself is readable to them. No `contentRead` charge, like the
 * library page and list_notes.
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { SpaceItemDto } from "@knotebook/shared";
import { NOTE_ID, noNul } from "../../notes/schemas.js";
import { resolveNoteAccess } from "../../notes/service.js";
import { isLibraryMember } from "../../references/access.js";
import { InvalidCursorError, listSpaceItemsWithCursors } from "../../references/queries.js";
import { spaceOfNote } from "../../storage/space.js";
import { BAD_CURSOR_MESSAGE } from "../keyset-cursor.js";
import { MCP_TEXT_MAX, truncateText } from "../limits.js";
import { NOTE_NOT_FOUND_MESSAGE } from "../note-read.js";
import { NEXT_CURSOR_DESCRIBE, PAGE_CUT_SHORT_DESCRIBE } from "../paging-strings.js";
import { toolError, toolResult } from "../tool-result.js";
import { canWriteNotes } from "../write-scope.js";
import { PAGE_CUT_RESERVE, countWithinWireBudget, wireCost } from "../wire-budget.js";
import type { McpToolCtx } from "../context.js";

export const MCP_SPACE_ITEMS_LIMIT_MAX = 50;
export const MCP_SPACE_ITEMS_LIMIT_DEFAULT = 20;
const QUERY_MAX = 200;

export const LIST_SPACE_ITEMS_DESCRIPTION =
  "List the files or the links in the library of the space a note is in — its owner's personal space or its group — " +
  "newest first, to find an item's `itemId`. Only the space's library members can list it: the owner of a personal space; " +
  "in a group, a member whose role can edit notes, or can both manage the group and read notes. " +
  "Pass `query` to search by name (files) or by title or address (links). " +
  `Up to ${MCP_SPACE_ITEMS_LIMIT_MAX} per call (default ${MCP_SPACE_ITEMS_LIMIT_DEFAULT}): pass \`nextCursor\` back as \`cursor\` for the next page, until it is null.`;

export const NOT_LIBRARY_MEMBER_MESSAGE = "You aren't a member of this note's space library, so you can't list it.";
export const NOT_LIBRARY_MEMBER_MESSAGE_TOKEN_WRITE =
  `${NOT_LIBRARY_MEMBER_MESSAGE} You can still add links to this note, and upload a file to it (that adds a new copy to the library), if you can edit it.`;
// A session has no create_transfer_token, so it can't upload.
export const NOT_LIBRARY_MEMBER_MESSAGE_SESSION = `${NOT_LIBRARY_MEMBER_MESSAGE} You can still add links to this note if you can edit it.`;

function notLibraryMemberMessage(ctx: McpToolCtx): string {
  if (!canWriteNotes(ctx)) return NOT_LIBRARY_MEMBER_MESSAGE;
  return ctx.authKind === "token" ? NOT_LIBRARY_MEMBER_MESSAGE_TOKEN_WRITE : NOT_LIBRARY_MEMBER_MESSAGE_SESSION;
}

export const LSI_NOTE_ID_DESCRIBE = "The id of a note in the space whose library you want, as returned by list_notes or search_notes.";
export const LSI_KIND_DESCRIBE = "`file` for uploaded files, `link` for web links.";
export const LSI_QUERY_DESCRIBE = "Text to look for, ignoring case: in a file's name, or in a link's title or address.";
export const LSI_TYPE_DESCRIBE = "Files only, ignored for links: `document`, `image`, `media` (audio or video) or `other`.";
export const LSI_CURSOR_DESCRIBE = "Opaque cursor from a previous call's `nextCursor`. Omit it to start at the first page.";
export const LSI_LIMIT_DESCRIBE =
  `How many items per page, 1 to ${MCP_SPACE_ITEMS_LIMIT_MAX}; default ${MCP_SPACE_ITEMS_LIMIT_DEFAULT}. A page holds fewer when the items are long.`;

export const listSpaceItemsInput = {
  note_id: NOTE_ID.describe(LSI_NOTE_ID_DESCRIBE),
  kind: z.enum(["file", "link"]).describe(LSI_KIND_DESCRIBE),
  query: z.string().max(QUERY_MAX).refine(noNul).optional().describe(LSI_QUERY_DESCRIBE),
  type: z.enum(["document", "image", "media", "other"]).optional().describe(LSI_TYPE_DESCRIBE),
  cursor: z.string().min(1).max(200).optional().describe(LSI_CURSOR_DESCRIBE),
  limit: z.number().int().min(1).max(MCP_SPACE_ITEMS_LIMIT_MAX).optional().describe(LSI_LIMIT_DESCRIBE),
};

const spaceItemForModelSchema = z.object({
  itemId: z.string(),
  kind: z.enum(["file", "link"]),
  fileName: z.string().nullable().optional().describe("For a file: its name, or null when it has none."),
  mime: z.string().optional().describe("For a file: its MIME type."),
  size: z.number().optional().describe("For a file: its size in bytes."),
  url: z.string().optional().describe("For a link: its address."),
  title: z
    .string()
    .max(MCP_TEXT_MAX)
    .nullable()
    .optional()
    .describe("For a link: its title, or null when none was given. Cut at 200 characters as written in JSON, with `titleTruncated`."),
  titleTruncated: z.literal(true).optional().describe("Present, and true, when `title` was cut."),
  createdAt: z.string().describe("When it was added to the library (ISO 8601)."),
  createdByHandle: z.string().nullable().describe("Who added it; null when that is no longer known."),
});

export const listSpaceItemsOutput = {
  noteId: z.string(),
  kind: z.enum(["file", "link"]),
  items: z.array(spaceItemForModelSchema).describe("This page of items, newest first."),
  nextCursor: z.string().nullable().describe(NEXT_CURSOR_DESCRIBE),
  pageCutShort: z.literal(true).optional().describe(PAGE_CUT_SHORT_DESCRIBE),
};

export interface ListSpaceItemsArgs {
  note_id: string;
  kind: "file" | "link";
  query?: string;
  type?: "document" | "image" | "media" | "other";
  cursor?: string;
  limit?: number;
}

function spaceItemForModel(i: SpaceItemDto): z.infer<typeof spaceItemForModelSchema> {
  const common = { itemId: i.id, createdAt: i.createdAt, createdByHandle: i.createdByHandle };
  if (i.kind === "file") return { kind: "file", fileName: i.fileName, mime: i.mime, size: i.size, ...common };
  const title = i.title === null ? null : truncateText(i.title);
  return {
    kind: "link",
    url: i.url,
    title: title?.text ?? null,
    ...(title?.truncated ? { titleTruncated: true as const } : {}),
    ...common,
  };
}

// Cursors are base64url (never escaped) and, sorted by creation time, far shorter than this.
const CURSOR_PLACEHOLDER = "x".repeat(200);

export async function listSpaceItemsTool(args: ListSpaceItemsArgs, ctx: McpToolCtx): Promise<CallToolResult> {
  const access = await resolveNoteAccess(ctx.db, ctx.userId, args.note_id);
  if (access.role === "none") return toolError("not_found", NOTE_NOT_FOUND_MESSAGE);
  const space = spaceOfNote(access);
  if (!(await isLibraryMember(ctx.db, ctx.userId, space))) return toolError("forbidden", notLibraryMemberMessage(ctx));
  let page: Awaited<ReturnType<typeof listSpaceItemsWithCursors>>;
  try {
    page = await listSpaceItemsWithCursors(ctx.db, ctx.userId, space, {
      kind: args.kind,
      ...(args.query === undefined ? {} : { q: args.query }),
      ...(args.type === undefined ? {} : { type: args.type }),
      sort: "created",
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      limit: args.limit ?? MCP_SPACE_ITEMS_LIMIT_DEFAULT,
    });
  } catch (err) {
    if (err instanceof InvalidCursorError) return toolError("invalid_body", BAD_CURSOR_MESSAGE);
    throw err;
  }
  const items = page.items.map(p => spaceItemForModel(p.item));
  const base = wireCost({ noteId: args.note_id, kind: args.kind, items: [], nextCursor: CURSOR_PLACEHOLDER }) + PAGE_CUT_RESERVE;
  const kept = countWithinWireBudget(items.map(wireCost), base);
  const cut = kept < items.length;
  const resumeAfter = cut || page.hasMore ? page.items[kept - 1] : undefined;
  return toolResult({
    noteId: args.note_id,
    kind: args.kind,
    items: items.slice(0, kept),
    nextCursor: resumeAfter?.cursor ?? null,
    ...(cut ? { pageCutShort: true as const } : {}),
  });
}

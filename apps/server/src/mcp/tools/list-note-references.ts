/**
 * Outside the collab gate and registered for every credential (reads only the DB). Visibility is `listNoteReferences`, the same
 * function behind `GET /api/notes/:id/references`. The description depends on `authKind` (a session has no `create_transfer_token`)
 * and on `canRead` (without collab there is no read_note_outline to point at). The list has at most 200 entries, but links of 2000
 * characters don't fit one reply, so it is cut by the wire budget and resumed by offset.
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { NoteReferenceDto } from "@knotebook/shared";
import { NOTE_ID } from "../../notes/schemas.js";
import { resolveRole } from "../../notes/service.js";
import { listNoteReferences } from "../../references/queries.js";
import { MCP_TEXT_MAX, truncateText } from "../limits.js";
import { NOTE_NOT_FOUND_MESSAGE, READ_RATE_LIMITED_MESSAGE } from "../note-read.js";
import { toolError, toolResult } from "../tool-result.js";
import { countWithinWireBudget, wireCost } from "../wire-budget.js";
import type { McpToolCtx } from "../context.js";

const HEAD =
  "List a note's references: other notes, files from a space's library, and web links, attached to the note apart from its content. " +
  "Each has a `referenceId` and a `kind` (`note`, `file` or `link`); one you can't access has only those two and `accessible: false`.";
const READ_NOTE_SENTENCE = "Read a referenced note with read_note_outline and read_note_section, passing its `noteId`.";
const FILE_SENTENCE_TOKEN =
  "To download a referenced file, call create_transfer_token with purpose `space_file_download`, this note's id as `note_id` " +
  "and the file's `itemId` as `space_item_id`; that works for every file listed as accessible, including one from another " +
  "space's library (after the note was moved or copied from another space) when you are a member of that library.";
const FILE_SENTENCE_SESSION = "No tool on this connection returns the contents of a referenced file.";
const FILE_SENTENCE_SESSION_EXTRACTED =
  "No tool on this connection downloads a referenced file; read_note_attachment reads the text the site extracted from one, with its `itemId` as `space_item_id`.";
const TAIL =
  "For a link, only its `url` and `title` are stored, not the page itself. " +
  "When the list is too long for one reply, `nextOffset` is a number: pass it back as `offset` for the rest; it is null on the last page.";

export function listNoteReferencesDescription(token: boolean, canRead: boolean, hasExtractor: boolean): string {
  const file = token ? FILE_SENTENCE_TOKEN : hasExtractor ? FILE_SENTENCE_SESSION_EXTRACTED : FILE_SENTENCE_SESSION;
  return [HEAD, ...(canRead ? [READ_NOTE_SENTENCE] : []), file, TAIL].join(" ");
}

export const LNR_OFFSET_DESCRIBE =
  "Where to continue, counted in references: `nextOffset` from the previous call. Omit it to start at the beginning. " +
  "The list is read again on each call, so a reference added or removed in between can shift it.";

export const listNoteReferencesInput = {
  note_id: NOTE_ID.describe("The note's id, as returned by list_notes or search_notes."),
  offset: z.number().int().min(0).optional().describe(LNR_OFFSET_DESCRIBE),
};

export const LNR_TITLE_DESCRIBE =
  "For a note, its title; for a link, its title, or null when none was given. Cut at 200 characters as written in JSON, with `titleTruncated`.";

const referenceForModelSchema = z.object({
  referenceId: z.string().describe("The reference's own id, not the id of what it points to."),
  kind: z.enum(["note", "file", "link"]),
  accessible: z.boolean().describe("False when you can't access what it points to; then only `referenceId` and `kind` are given."),
  noteId: z.string().optional().describe("For a note: the referenced note's id."),
  title: z.string().max(MCP_TEXT_MAX).nullable().optional().describe(LNR_TITLE_DESCRIBE),
  titleTruncated: z.literal(true).optional().describe("Present, and true, when `title` was cut."),
  itemId: z.string().optional().describe("For a file or a link: its id in the space's library."),
  fileName: z.string().nullable().optional().describe("For a file: its name, or null when it has none."),
  mime: z.string().optional().describe("For a file: its MIME type."),
  size: z.number().optional().describe("For a file: its size in bytes."),
  url: z.string().optional().describe("For a link: its address."),
});

export const listNoteReferencesOutput = {
  noteId: z.string(),
  references: z.array(referenceForModelSchema).describe("Notes first, then files, then links, each in the order they were added."),
  nextOffset: z
    .number()
    .nullable()
    .describe("Pass this back as `offset` for the rest of the list; null means this was the last part."),
};

export type ReferenceForModel = z.infer<typeof referenceForModelSchema>;

function titleFields(title: string): { title: string; titleTruncated?: true } {
  const t = truncateText(title);
  return { title: t.text, ...(t.truncated ? { titleTruncated: true as const } : {}) };
}

/** The export manifest uses this too, so its entries and this tool's agree field for field. */
export function referenceForModel(r: NoteReferenceDto): ReferenceForModel {
  if (!r.accessible) return { referenceId: r.id, kind: r.kind, accessible: false };
  if (r.kind === "note") return { referenceId: r.id, kind: "note", accessible: true, noteId: r.noteId, ...titleFields(r.title) };
  if (r.kind === "file") return { referenceId: r.id, kind: "file", accessible: true, itemId: r.itemId, fileName: r.fileName, mime: r.mime, size: r.size };
  return { referenceId: r.id, kind: "link", accessible: true, itemId: r.itemId, url: r.url, ...(r.title === null ? { title: null } : titleFields(r.title)) };
}

export async function listNoteReferencesTool(args: { note_id: string; offset?: number }, ctx: McpToolCtx): Promise<CallToolResult> {
  // Not `authorizeNoteRead`: listing references is not reading the note's content, so no presence. Role first, so a `none` doesn't spend the limiter.
  if ((await resolveRole(ctx.db, ctx.userId, args.note_id)) === "none") return toolError("not_found", NOTE_NOT_FOUND_MESSAGE);
  if (!ctx.limiters.contentRead.consume(ctx.userId)) return toolError("too_many_requests", READ_RATE_LIMITED_MESSAGE);
  const offset = args.offset ?? 0;
  const rest = (await listNoteReferences(ctx.db, ctx.userId, args.note_id)).slice(offset).map(referenceForModel);
  const kept = countWithinWireBudget(rest.map(wireCost), wireCost({ noteId: args.note_id, references: [], nextOffset: offset + rest.length }));
  return toolResult({
    noteId: args.note_id,
    references: rest.slice(0, kept),
    nextOffset: kept < rest.length ? offset + kept : null,
  });
}

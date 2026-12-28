import { z } from "zod";
import { SECTION_ID_RE } from "@knotebook/shared";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { MCP_PAGE_MAX, MCP_SECTION_CHARS, truncateText } from "../../mcp/limits.js";
import { searchNotesInput } from "../../mcp/tools/search-notes.js";
import { listNotesInput } from "../../mcp/tools/list-notes.js";
import { readNoteOutlineInput } from "../../mcp/tools/read-note-outline.js";
import { readNoteSectionInput } from "../../mcp/tools/read-note-section.js";
import { listNoteReferencesInput } from "../../mcp/tools/list-note-references.js";
import { readNoteAttachmentInput } from "../../mcp/tools/read-note-attachment.js";
import { UPLOAD_ID } from "../../mcp/tools/read-note-image.js";
import { noNul } from "../../notes/schemas.js";
import { SEARCH_MATCHES_PER_NOTE } from "../../notes/search-sql.js";
import type { ChatToolDef } from "../upstream.js";
import { chatToolNames, type ChatScope } from "./scope.js";
import { INVALID_ARGUMENTS_MESSAGE, SECTION_ID_INVALID_MESSAGE } from "./strings.js";

export const CHAT_TOOL_NAMES = ["search_notes", "list_notes", "read_note_outline", "read_note_section", "list_note_references", "read_note_attachment"] as const;
export type ChatToolName = (typeof CHAT_TOOL_NAMES)[number];

export interface ChatToolLimits { searchLimit: number; listNotesLimit: number; listChars: number }

export const READ_SECTIONS_MAX = 10;
export const READ_NOTE_SECTION_DESCRIPTION =
  `Read sections of one note as Markdown. Pass up to ${READ_SECTIONS_MAX} section ids of the same note in \`section_ids\` to read several in one call; each comes back whole up to ${MCP_SECTION_CHARS} characters, and sections that did not fit are listed in \`notSent\`, so read those in another call. While a section's \`truncated\` is true, pass only that id with \`nextOffset\` as \`offset\` to read on. Cite a section as [<section heading>](/notes/<note id>#b-<sectionId>), or /notes/<note id> for \`_top\`.`;
const NOTE_ID = "The note's id, as returned by search_notes, list_notes or the reference list.";
// The same checks as the MCP section id field (`SEC`), so nothing reaches the note reader that MCP couldn't send; only the message is the chat's own.
const CHAT_SECTION_ID = z.string().max(64, SECTION_ID_INVALID_MESSAGE).regex(SECTION_ID_RE, SECTION_ID_INVALID_MESSAGE).refine(noNul, SECTION_ID_INVALID_MESSAGE);

// Field rules are the MCP tool's own (same zod field schemas, chat descriptions); z.object strips unknown keys rather than rejecting them.
export function chatToolSchemas(l: ChatToolLimits) {
  return {
    search_notes: z.object({
      query: searchNotesInput.query.describe("Keywords to look for in note titles and body text, separated by spaces; a phrase in double quotes is one keyword. Matched literally."),
      keywords: searchNotesInput.keywords.describe("`all` (default): a note must contain every keyword. `any`: at least one, notes with more keywords first."),
      limit: z.number().int().min(1).max(l.searchLimit).optional().describe(`How many notes to return, 1 to ${l.searchLimit}. Defaults to ${l.searchLimit}.`),
    }),
    list_notes: z.object({
      cursor: listNotesInput.cursor.describe("Pass `nextCursor` from the previous call for the next notes."),
      limit: z.number().int().min(1).max(l.listNotesLimit).optional().describe(`How many notes, 1 to ${l.listNotesLimit}. Defaults to ${l.listNotesLimit}.`),
    }),
    read_note_outline: z.object({
      note_id: readNoteOutlineInput.note_id.describe(NOTE_ID),
      section_offset: readNoteOutlineInput.section_offset.describe("Where to start in the section list, counted in sections. Use `nextSectionOffset` from the previous call."),
    }),
    // The raw array is checked for 1 to 10 before duplicates are dropped (read-sections.ts), so eleven ids are refused even if some repeat.
    read_note_section: z.object({
      note_id: readNoteSectionInput.note_id.describe(NOTE_ID),
      section_ids: z.array(CHAT_SECTION_ID).min(1).max(READ_SECTIONS_MAX).describe(`1 to ${READ_SECTIONS_MAX} \`sectionId\` values of this note, from read_note_outline or search_notes; \`_top\` is the text before the first heading.`),
      offset: readNoteSectionInput.offset.describe("Where to resume, in characters. Only with exactly one id in `section_ids`; use `nextOffset` from the previous call."),
    }),
    list_note_references: z.object({
      note_id: listNoteReferencesInput.note_id.describe(NOTE_ID),
      offset: listNoteReferencesInput.offset.describe("Where to resume, counted in references. Use `nextOffset` from the previous call."),
    }),
    // Which ids go together is checked in the executor, not with a refine, which would not show in the published schema.
    read_note_attachment: z.object({
      note_id: readNoteAttachmentInput.note_id.optional().describe("The id of the note the file is attached to or referenced from. Leave it out for a file in the reference list before the question."),
      upload_id: UPLOAD_ID.optional().describe("The file's upload id; `/api/uploads/<id>` is accepted too."),
      space_item_id: readNoteAttachmentInput.space_item_id.describe("A library file's `itemId`. Give this or `upload_id`, not both."),
      section_id: readNoteAttachmentInput.section_id.describe("The part's id, such as `p1`; for a search_notes match in a file, its `sectionId` unless it is `_refs`. Omit it to start at the first part."),
      offset: readNoteAttachmentInput.offset.describe("Where to resume in the part, in characters. Use `nextOffset` from the previous call."),
    }),
  } satisfies Record<ChatToolName, z.AnyZodObject>;
}

export function chatToolDescriptions(l: ChatToolLimits, o: { hasExtractor: boolean; limited: boolean }): Record<ChatToolName, string> {
  const which = o.limited ? "in this conversation's references" : "the user can read";
  const libraryFiles = o.limited
    ? ""
    : " For a library file a note references (`itemId` from list_note_references, or `reference.itemId` of a search_notes match), pass `note_id` and `space_item_id`.";
  return {
    search_notes: `Search the notes ${which} by keywords in titles and body text. Returns up to ${l.searchLimit} notes, each with up to ${SEARCH_MATCHES_PER_NOTE} matching sections (sectionId, heading, a short excerpt). There is no next page: if more notes matched than were sent, search again with more specific keywords.`,
    list_notes: `List the notes ${which}, most recently updated first, up to ${l.listNotesLimit} per call. Pass \`nextCursor\` back as \`cursor\` for more.`,
    read_note_outline: `Read a note's outline: its title and its sections' headings, each with a sectionId and its size in characters. Call this before read_note_section. Up to ${MCP_PAGE_MAX} sections per call; while \`truncated\` is true, pass \`nextSectionOffset\` as \`section_offset\`.`,
    read_note_section: READ_NOTE_SECTION_DESCRIPTION,
    list_note_references: o.hasExtractor
      ? "List the references a note cites: other notes (read them with read_note_outline), library files (read their extracted text with read_note_attachment, passing this note's id as `note_id` and the file's `itemId` as `space_item_id`) and links (address and title only; never fetched). Pass `nextOffset` back as `offset` for more."
      : "List the references a note cites: other notes (read them with read_note_outline), library files (only the name is known; their content can't be read here) and links (address and title only; never fetched). Pass `nextOffset` back as `offset` for more.",
    read_note_attachment: `Read the text the site extracted from a file, one part (page, slide, sheet or section) at a time, up to ${MCP_SECTION_CHARS} characters per call. For a file attached in a note's body (the /api/uploads/<id> in a file block, or \`attachment.uploadId\` of a search_notes match), pass \`note_id\` and \`upload_id\`.${libraryFiles} For a library file in the reference list before the question, pass only \`space_item_id\`. Omit section_id to start at the first part, then follow \`nextSectionId\`; while \`truncated\` is true, pass \`nextOffset\` as \`offset\`.`,
  };
}

export function buildChatTools(l: ChatToolLimits, opts: { hasExtractor: boolean; scope: ChatScope | null }): ChatToolDef[] {
  const schemas = chatToolSchemas(l);
  const descriptions = chatToolDescriptions(l, { hasExtractor: opts.hasExtractor, limited: opts.scope !== null });
  return chatToolNames(opts).map(name => {
    const parameters = toJsonSchemaCompat(schemas[name]) as Record<string, unknown>;
    // The converter adds a draft-07 `$schema` key that the tool definitions sent to models never carried.
    delete parameters.$schema;
    return { name, description: descriptions[name], parameters };
  });
}

/** What the model is told when its arguments fail a chat schema: the first issue, as zod or the schema words it, cut like every refusal. */
export function argumentsErrorMessage(error: z.ZodError): string {
  return truncateText(error.issues[0]?.message ?? INVALID_ARGUMENTS_MESSAGE).text;
}

export const IGNORED_ARGUMENTS_MAX = 5;
export const IGNORED_ARGUMENT_NAME_MAX = 40;

/** Keys the schema doesn't know, so a misspelt `ofset` shows up in the result instead of silently reading page one again. */
export function ignoredArguments(schema: z.AnyZodObject, args: unknown): string[] {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
  const known = new Set(Object.keys(schema.shape));
  return Object.keys(args).filter(k => !known.has(k)).slice(0, IGNORED_ARGUMENTS_MAX).map(k => k.slice(0, IGNORED_ARGUMENT_NAME_MAX));
}

// Once per result, however many sections it holds; `<sectionId>` stays a placeholder because the ids are right next to it.
export const sectionNote = (noteId: string) =>
  `Cite a section as [<section heading>](/notes/${noteId}#b-<sectionId>), or /notes/${noteId} for _top.`;
export const NOT_SENT_SPLIT = "These sections were not sent; read them separately.";
export const NOT_SENT_BUDGET = "The reading budget for this question is used up: these sections can't be read in this question, so don't request them again.";
export const TRUNCATED_BUDGET = "The reading budget for this question is used up: the rest of any section whose `truncated` is true can't be read in this question, so don't request its next page.";

export interface SectionEntry { id: string; level: number; chars: number; markdown: string; truncated: boolean; nextOffset: number | null }
export type SectionsResultPart = SectionEntry | { id: string; code: "section_not_found" };

/** Key order is the recorded one (`more` right after `sections` when nothing was held back); `lastEdited` is left out when no section was read, as recorded. */
export function sectionsResult(o: { noteId: string; sections: readonly SectionsResultPart[]; notSent?: readonly string[]; more?: string; code?: string; lastEdited?: unknown; ignored?: readonly string[] }): string {
  return JSON.stringify({
    sections: o.sections,
    ...(o.notSent && o.notSent.length > 0 ? { notSent: o.notSent } : {}),
    ...(o.more !== undefined ? { more: o.more } : {}),
    ...(o.code !== undefined ? { code: o.code } : {}),
    ...(o.lastEdited !== undefined ? { lastEdited: o.lastEdited } : {}),
    note: sectionNote(o.noteId),
    ...(o.ignored && o.ignored.length > 0 ? { ignoredArguments: o.ignored } : {}),
  });
}

/** One MCP `read_note_section` result as a section entry: the edit fingerprint and the MCP's own `note` (about replacing the section) are left out. */
export function toSectionEntry(s: { section: { id: string; level: number; chars: number; markdown: string }; truncated: boolean; nextOffset: number | null }): SectionEntry {
  return { id: s.section.id, level: s.section.level, chars: s.section.chars, markdown: s.section.markdown, truncated: s.truncated, nextOffset: s.nextOffset };
}

export const SEARCH_MORE = (n: number) => `${n} or more matching notes were not sent; search again with more specific keywords.`;
export const LIST_NOTES_CUT = "The reading budget for this question is nearly used up; more notes were not sent, and this question can't list further.";

/** How many leading items fit when the whole JSON, with the continuation text reserved, must stay within `max`; "none" when not even one item does. */
export function fitWholeItems<T>(build: (kept: T[], cut: boolean) => unknown, items: readonly T[], max: number): { kept: number } | "none" {
  if (JSON.stringify(build(items as T[], false)).length <= max) return { kept: items.length };
  let lo = 0, hi = items.length - 1;
  if (JSON.stringify(build([], true)).length > max) return "none";
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(build(items.slice(0, mid) as T[], true)).length <= max) lo = mid;
    else hi = mid - 1;
  }
  // An empty list with a continuation would have the model ask for the same page again.
  return lo === 0 ? "none" : { kept: lo };
}

export type ProjectedResult = { content: string } | "budget_exhausted";
type Ignored = readonly string[];

const withIgnored = (ignored: Ignored) => (ignored.length > 0 ? { ignoredArguments: ignored } : {});

/** `body(kept)` is the whole result with the first `kept` items, so what is measured is exactly what is sent. */
function fitted<T>(items: readonly T[], body: (kept: number) => unknown, max: number): ProjectedResult {
  const fit = fitWholeItems(slice => body(slice.length), items, max);
  return fit === "none" ? "budget_exhausted" : { content: JSON.stringify(body(fit.kept)) };
}

export interface OutlineStructured { note: unknown; folder: unknown; totalChars: number; sections: readonly unknown[]; truncated: boolean; nextSectionOffset: number | null; lastEdited: unknown; titleFingerprint?: string; knowledgeFields?: unknown }

export function projectOutline(s: OutlineStructured, args: { note_id: string; section_offset?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  return fitted(s.sections, kept => {
    const cut = kept < s.sections.length;
    return {
      note: s.note,
      folder: s.folder,
      totalChars: s.totalChars,
      sections: s.sections.slice(0, kept),
      truncated: cut ? true : s.truncated,
      nextSectionOffset: cut ? (args.section_offset ?? 0) + kept : s.nextSectionOffset,
      lastEdited: s.lastEdited,
      ...withIgnored(ignored),
    };
  }, max);
}

export interface ReferencesStructured { noteId: string; references: readonly unknown[]; nextOffset: number | null }

export function projectReferences(s: ReferencesStructured, args: { note_id: string; offset?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  const rest = s.references;
  return fitted(rest, kept => ({
    noteId: s.noteId,
    references: rest.slice(0, kept),
    nextOffset: kept < rest.length ? (args.offset ?? 0) + kept : s.nextOffset,
    ...withIgnored(ignored),
  }), max);
}

export interface ListNotesStructured { notes: readonly unknown[]; nextCursor: string | null; pageCutShort?: true }

/** A cut here can't be resumed: the tool's cursor encodes the last kept row's sort key, which the projected notes don't carry. */
export function projectListNotes(s: ListNotesStructured, _args: { cursor?: string; limit?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  return fitted(s.notes, kept =>
    kept < s.notes.length
      ? { notes: s.notes.slice(0, kept), nextCursor: null, note: LIST_NOTES_CUT, ...withIgnored(ignored) }
      : { notes: s.notes, nextCursor: s.nextCursor, ...(s.pageCutShort ? { pageCutShort: true } : {}), ...withIgnored(ignored) }, max);
}

export interface SearchStructured { notes: readonly unknown[]; truncated: boolean; matchesTruncated?: true }

export function projectSearch(s: SearchStructured, _args: { query: string; keywords?: "all" | "any"; limit?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  return fitted(s.notes, kept => {
    const cut = kept < s.notes.length;
    return {
      notes: s.notes.slice(0, kept),
      truncated: cut ? true : s.truncated,
      ...(s.matchesTruncated ? { matchesTruncated: true } : {}),
      ...(cut ? { note: SEARCH_MORE(s.notes.length - kept) } : {}),
      ...withIgnored(ignored),
    };
  }, max);
}

/** One page of text: sent whole or not at all. */
export function projectAttachment(s: Record<string, unknown>, _args: { note_id?: string; upload_id?: string; space_item_id?: string; section_id?: string; offset?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  const content = JSON.stringify({ ...s, ...withIgnored(ignored) });
  return content.length <= max ? { content } : "budget_exhausted";
}

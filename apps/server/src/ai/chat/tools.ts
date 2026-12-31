import { z } from "zod";
import { SEARCH_GROUP_KINDS, SECTION_ID_RE, type ChatReadCut, type SearchGroupKind } from "@knotebook/shared";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { MCP_PAGE_MAX, MCP_SECTION_CHARS, truncateText } from "../../mcp/limits.js";
import { listNotesInput } from "../../mcp/tools/list-notes.js";
import { readNoteOutlineInput } from "../../mcp/tools/read-note-outline.js";
import { readNoteSectionInput } from "../../mcp/tools/read-note-section.js";
import { listNoteReferencesInput } from "../../mcp/tools/list-note-references.js";
import { readNoteAttachmentInput } from "../../mcp/tools/read-note-attachment.js";
import { UPLOAD_ID } from "../../mcp/tools/read-note-image.js";
import { inTurns, searchNotesInputFor } from "../../mcp/tools/search-notes.js";
import { noNul } from "../../notes/schemas.js";
import { SEARCH_MATCHES_PER_NOTE } from "../../notes/search-sql.js";
import type { ChatToolDef } from "../upstream.js";
import { chatToolNames, listedKinds, type ChatScope } from "./scope.js";
import { CITE_FILE, INVALID_ARGUMENTS_MESSAGE, READ_CUT_REASON, SECTION_ID_INVALID_MESSAGE } from "./strings.js";

export const CHAT_TOOL_NAMES = ["search_notes", "list_notes", "read_note_outline", "read_note_section", "list_note_references", "read_note_attachment"] as const;
export type ChatToolName = (typeof CHAT_TOOL_NAMES)[number];

export interface ChatToolLimits { searchLimit: number; listNotesLimit: number; listChars: number }

export const READ_SECTIONS_MAX = 10;
/** Read from one file in one call whenever they fit; with a model whose context size is given, up to READ_PARTS_ROOMY. */
export const READ_PARTS_MAX = 10;
export const READ_PARTS_ROOMY = 50;
// More than are read isn't refused: a model that asks for a whole file at once gets the first ones and the rest in `notSent`.
export const PART_IDS_MAX = 200;
/** Only the shape; a range is expanded, and its size checked, in read-sections.ts. */
const PART_ID_OR_RANGE_RE = /^(p|s|sh|sec)[1-9][0-9]{0,5}(-(p|s|sh|sec)?[1-9][0-9]{0,5})?$/;
export const READ_NOTE_SECTION_DESCRIPTION =
  `Read sections of one note as Markdown. Pass up to ${READ_SECTIONS_MAX} section ids of the same note in \`section_ids\` to read several in one call; each comes back whole up to ${MCP_SECTION_CHARS} characters, and sections that did not fit are listed in \`notSent\`, so read those in another call. While a section's \`truncated\` is true, pass only that id with \`nextOffset\` as \`offset\` to read on. Cite a section as [<section heading>](/notes/<note id>#b-<sectionId>), or [<note title>](/notes/<note id>) for \`_top\`.`;
const NOTE_ID = "The note's id, as returned by search_notes, list_notes or the reference list.";
// The same checks as the MCP section id field (`SEC`), so nothing reaches the note reader that MCP couldn't send; only the message is the chat's own.
export const CHAT_SECTION_ID = z.string().max(64, SECTION_ID_INVALID_MESSAGE).regex(SECTION_ID_RE, SECTION_ID_INVALID_MESSAGE).refine(noNul, SECTION_ID_INVALID_MESSAGE);

function searchSchema(l: ChatToolLimits, hasExtractor: boolean): z.AnyZodObject {
  const input = searchNotesInputFor(true);
  const named = z.object({
    query: input.query.describe("The words to look for, separated by spaces."),
    limit: z.number().int().min(1).max(l.searchLimit).optional().describe(`How many of each kind${hasExtractor ? ", or places with `file_id`," : ""} to return, 1 to ${l.searchLimit}. Defaults to ${l.searchLimit}.`),
  });
  return hasExtractor
    ? named.extend({
        file_id: input.file_id.describe("List only this file's places: its `id` from `files`."),
        cursor: input.cursor.describe("Only with `file_id`: `nextCursor` from the previous call, for more places."),
      })
    : named;
}

// Field rules are the MCP tool's own (same zod field schemas, chat descriptions); z.object strips unknown keys rather than rejecting them.
export function chatToolSchemas(l: ChatToolLimits, o: { hasExtractor: boolean; partsPerCall?: number }) {
  const partsPerCall = o.partsPerCall ?? READ_PARTS_MAX;
  return {
    search_notes: searchSchema(l, o.hasExtractor),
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
      note_id: readNoteAttachmentInput.note_id.optional().describe("The note the file is attached to or referenced from. Leave it out for a file in the reference list before the question, or found without a `noteId`."),
      upload_id: UPLOAD_ID.optional().describe("The file's upload id; `/api/uploads/<id>` is accepted too."),
      space_item_id: readNoteAttachmentInput.space_item_id.describe("A library file's id. Give this or `upload_id`, not both."),
      section_id: readNoteAttachmentInput.section_id.describe("The part's id, such as `p1`: the `sectionId` of a search_notes match in the file. Omit it to start at the first part."),
      section_ids: z.array(z.string().regex(PART_ID_OR_RANGE_RE)).min(1).max(PART_IDS_MAX).optional().describe(`Instead of \`section_id\`: 1 to ${partsPerCall} parts of this file to read in one call, as ids such as \`p1\` or ranges such as \`p1-${partsPerCall}\`.`),
      offset: readNoteAttachmentInput.offset.describe("Where to resume in the part, in characters. Only with one part; use `nextOffset` from the previous call."),
    }),
  } satisfies Record<ChatToolName, z.AnyZodObject>;
}

/** For a question that can read only library files: without the ids of notes and uploads. */
const filesOnlySchema = (s: ReturnType<typeof chatToolSchemas>["read_note_attachment"]) =>
  s.omit({ note_id: true, upload_id: true }).extend({
    space_item_id: s.shape.space_item_id.describe("The file's `itemId` from the reference list before the question, or its `id` from search_notes."),
  });

function searchDescription(l: ChatToolLimits, which: string, o: { hasExtractor: boolean; filesOnly?: boolean }): string {
  const where = o.filesOnly === true
    ? `Search the library files ${which} by name and extracted text.`
    : `Search the notes and files ${which}: notes by title and text, attachments and library files by name${o.hasExtractor ? " and extracted text" : " only"}.`;
  const found = o.hasExtractor
    ? `Each has its first 3 places (\`sectionId\`, \`label\` with the ${o.filesOnly === true ? "page" : "heading or page"}, an excerpt); for all of a file's, pass its \`id\` as \`file_id\``
    : "A note has its first 3 places (`sectionId`, `label` with the heading, an excerpt)";
  return `${where} Literal, ignoring case; put spaces between CJK words. One of the words is enough (a single character beside longer ones isn't; if all are single characters, all must be there), and what has more of them comes first. \`+word\` must be there, \`-word\` must not; \`"a phrase"\` is one word; \`+a OR b\` needs either; \`intitle:word\` looks only at titles and file names; \`filetype:pdf\` finds only such files. Returns up to ${l.searchLimit} of each kind. ${found}. There is no next page: if \`totals\` is more than was sent, search again with more specific words.`;
}

export function chatToolDescriptions(l: ChatToolLimits, o: { hasExtractor: boolean; limited: boolean; filesOnly?: boolean; partsPerCall?: number }): Record<ChatToolName, string> {
  const which = o.limited ? "in this conversation's references" : "the user can read";
  const cited = o.limited ? "" : " For a library file in list_note_references, pass `note_id` and its `itemId` as `space_item_id`.";
  const found = o.filesOnly === true
    ? " For a file found by search_notes, pass its `id` as `space_item_id`."
    : ` For a file found by search_notes, pass its \`id\` as \`upload_id\` (an \`attachment\`) or \`space_item_id\` (a \`library\` file), and its \`noteId\`, if it has one, as \`note_id\`. For a file block in a note (/api/uploads/<id>), pass \`note_id\` and \`upload_id\`.${cited}`;
  return {
    search_notes: searchDescription(l, which, o),
    list_notes: `List the notes ${which}, most recently updated first, up to ${l.listNotesLimit} per call; a page can hold fewer, to keep the result small. While \`nextCursor\` isn't null there are more: pass it back as \`cursor\`.`,
    read_note_outline: `Read a note's outline: its title and its sections' headings, each with a sectionId and its size in characters. Call this before read_note_section. Up to ${MCP_PAGE_MAX} sections per call; while \`truncated\` is true, pass \`nextSectionOffset\` as \`section_offset\`.`,
    read_note_section: READ_NOTE_SECTION_DESCRIPTION,
    list_note_references: o.hasExtractor
      ? "List the references a note cites: other notes (read them with read_note_outline), library files (read their extracted text with read_note_attachment, passing this note's id as `note_id` and the file's `itemId` as `space_item_id`) and links (address and title only; never fetched). Pass `nextOffset` back as `offset` for more."
      : "List the references a note cites: other notes (read them with read_note_outline), library files (only the name is known; their content can't be read here) and links (address and title only; never fetched). Pass `nextOffset` back as `offset` for more.",
    read_note_attachment: `Read the text the site extracted from a file, by part (page, slide, sheet or section), up to ${MCP_SECTION_CHARS} characters of each.${found} For a library file in the reference list before the question, pass only \`space_item_id\`. Omit section_id to start at the first part; \`parts\` in the result is how many there are. Then read up to ${o.partsPerCall ?? READ_PARTS_MAX} parts together with \`section_ids\`, as ids or as a range such as \`p2-${(o.partsPerCall ?? READ_PARTS_MAX) + 1}\`, rather than one at a time; parts that were not sent are listed in \`notSent\`, and \`more\` says why; when none are, go on from \`nextSectionId\`. While a part's \`truncated\` is true, pass only that id with \`nextOffset\` as \`offset\` to read on. ${CITE_FILE}`,
  };
}

export function buildChatTools(l: ChatToolLimits, opts: { hasExtractor: boolean; scope: ChatScope | null; partsPerCall?: number }): ChatToolDef[] {
  const schemas = chatToolSchemas(l, opts);
  const filesOnly = opts.scope !== null && !listedKinds(opts.scope, opts.hasExtractor).notes;
  const descriptions = chatToolDescriptions(l, { hasExtractor: opts.hasExtractor, limited: opts.scope !== null, filesOnly, partsPerCall: opts.partsPerCall });
  return chatToolNames(opts).map(name => {
    const parameters = toJsonSchemaCompat(filesOnly && name === "read_note_attachment" ? filesOnlySchema(schemas[name]) : schemas[name]) as Record<string, unknown>;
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
  `Cite a section as [<section heading>](/notes/${noteId}#b-<sectionId>), or [<note title>](/notes/${noteId}) for _top.`;
export const NOT_SENT_SPLIT = "These sections were not sent; read them separately.";
const perCut = (text: (reason: string) => string): Record<ChatReadCut, string> => ({ room: text(READ_CUT_REASON.room), calls: text(READ_CUT_REASON.calls), time: text(READ_CUT_REASON.time) });
export const NOT_SENT_BUDGET = perCut(reason => `${reason}: these sections can't be read in this question, so don't request them again.`);
export const TRUNCATED_BUDGET = perCut(reason => `${reason}: the rest of any section whose \`truncated\` is true can't be read in this question, so don't request its next page.`);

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

/** Facts only, for a result whose `message` says not to search again. */
export const NOT_SENT_FACT = (n: number) => `${n} of the results found were not sent.`;
export const MORE_MATCHED_FACT = "More matched than are listed (see `totals`).";
export const SEARCH_MORE = (n: number) => `${n} of the results found were not sent; search again with more specific words.`;
/** `limit`: the most one search can be asked for, whatever this one was. */
export const MORE_MATCHED = (limit: number) => `More matched than are listed (see \`totals\`): one search sends at most ${limit} of each kind. To see the rest, search again and leave out the ones you already have with \`-word\`, or use more specific words.`;
export const FEWER_PLACES = `To fit, some results have fewer than their first ${SEARCH_MATCHES_PER_NOTE} places.`;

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

/** What these fields add to the length of a result. */
export const fieldChars = (fields: object) => (Object.keys(fields).length > 0 ? JSON.stringify(fields).length - 1 : 0);
export const ignoredChars = (ignored: Ignored) => fieldChars(withIgnored(ignored));

function whole(result: object, max: number, ignored: Ignored): ProjectedResult {
  const content = JSON.stringify({ ...result, ...withIgnored(ignored) });
  return content.length <= max ? { content } : "budget_exhausted";
}

/** `body(kept)` is the whole result with the first `kept` items, so what is measured is exactly what is sent. */
function fitted<T>(items: readonly T[], body: (kept: number) => unknown, max: number): ProjectedResult {
  const fit = fitWholeItems(slice => body(slice.length), items, max);
  return fit === "none" ? "budget_exhausted" : { content: JSON.stringify(body(fit.kept)) };
}

export const NOT_SENT_FILE_PARTS = "These parts were not sent; pass them in `section_ids` of your next call.";
const PART_CITED = { page: "page", slide: "slide", sheet: "sheet", section: "section" } as const;
export interface AttachmentPart { id: string; kind: keyof typeof PART_CITED; number: number; text: string; notRecognized?: true }
export interface AttachmentStructured { attachment: { name: string; status: string; parts: number }; part: AttachmentPart; truncated: boolean; nextOffset: number | null; nextSectionId: string | null }
export type FilePartEntry = AttachmentPart & { truncated: boolean; nextOffset: number | null };

const fileNote = (s: AttachmentStructured) => `Cite this file in plain text, never as a link: (${s.attachment.name}, ${PART_CITED[s.part.kind]} ${s.part.number}).`;

/** `last` is the result of the last part sent. Without `nextSectionId` while parts were held back: following it would skip them. */
export function filePartsResult(o: { last?: AttachmentStructured; parts: readonly (FilePartEntry | { id: string; code: "section_not_found" })[]; notSent?: readonly string[]; more?: string; code?: string; ignored?: readonly string[] }): string {
  const notSent = o.notSent ?? [];
  return JSON.stringify({
    ...(o.last !== undefined ? { attachment: o.last.attachment } : {}),
    parts: o.parts,
    ...(notSent.length > 0 ? { notSent } : o.last !== undefined ? { nextSectionId: o.last.nextSectionId } : {}),
    ...(o.more !== undefined ? { more: o.more } : {}),
    ...(o.code !== undefined ? { code: o.code } : {}),
    ...(o.last !== undefined ? { note: fileNote(o.last) } : {}),
    ...withIgnored(o.ignored ?? []),
  });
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

/** The id of the reference itself opens nothing in chat, and a model takes it for the id of what it points to. */
export function withoutReferenceId<T extends { referenceId: string }>({ referenceId: _id, ...rest }: T): Omit<T, "referenceId"> {
  return rest;
}

export interface ReferencesStructured { noteId: string; references: readonly { referenceId: string }[]; nextOffset: number | null }

export function projectReferences(s: ReferencesStructured, args: { note_id: string; offset?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  const rest = s.references.map(withoutReferenceId);
  return fitted(rest, kept => ({
    noteId: s.noteId,
    references: rest.slice(0, kept),
    nextOffset: kept < rest.length ? (args.offset ?? 0) + kept : s.nextOffset,
    ...withIgnored(ignored),
  }), max);
}

export interface ListNotesStructured { notes: readonly unknown[]; nextCursor: string | null; pageCutShort?: true }

/** The tool has already cut the page to fit: only it has the sort key a cut page's cursor is made from. */
export function projectListNotes(s: ListNotesStructured, _args: { cursor?: string; limit?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  return whole(s, max, ignored);
}

export interface FoundFile { id: string; source: "attachment" | "library"; name: string; noteId?: string; matches?: readonly unknown[] }
type Found = object & { matches?: readonly unknown[] };
/** Only `notes` and `files` are cut to fit: without the rest, a search that wasn't finished would pass for one that found nothing. */
export interface SearchStructured {
  notes: readonly Found[];
  files: readonly FoundFile[];
  totals?: Partial<Record<SearchGroupKind, number>>;
  incomplete?: readonly SearchGroupKind[];
  message?: string;
  wordsNotUsed?: string;
  nextCursor?: string | null;
}

const placesFound = (f: Found): number => f.matches?.length ?? 0;

/**
 * To fit, results first give up places, down to one each, and only then are left out; what room is left is filled with places again, the best results first.
 * `searchLimit`: the most of each kind one search can be asked for. `stopSearching`: `message` tells the model not to search again.
 */
export function projectSearch(s: SearchStructured, args: { query: string; limit?: number; file_id?: string; cursor?: string }, max: number, ignored: Ignored, searchLimit: number, stopSearching = false): ProjectedResult {
  // The tool has already cut the places of one file to fit: only it can make the cursor that goes on after the last one.
  if (args.file_id !== undefined) return whole(s, max, ignored);
  const { notes, files, ...rest } = s;
  const groups: Record<SearchGroupKind, readonly Found[]> = { note: notes, attachment: files.filter(f => f.source === "attachment"), library: files.filter(f => f.source === "library") };
  const found = inTurns<Found>(SEARCH_GROUP_KINDS.map(kind => groups[kind]));
  const body = (kept: number, places: readonly number[]) => {
    const sent = new Map(found.slice(0, kept).map((f, i) => [f, f.matches === undefined ? f : { ...f, matches: f.matches.slice(0, places[i]) }]));
    const sentOf = (group: readonly Found[]) => group.flatMap(f => sent.get(f) ?? []);
    const moreMatched = SEARCH_GROUP_KINDS.some(kind => (s.totals?.[kind] ?? 0) > groups[kind].filter(f => sent.has(f)).length);
    const note = [...(kept < found.length ? [(stopSearching ? NOT_SENT_FACT : SEARCH_MORE)(found.length - kept)] : []), ...(moreMatched ? [stopSearching ? MORE_MATCHED_FACT : MORE_MATCHED(searchLimit)] : []), ...(found.slice(0, kept).some((f, i) => places[i]! < placesFound(f)) ? [FEWER_PLACES] : [])];
    return { notes: sentOf(notes), files: sentOf(files), ...rest, ...(note.length > 0 ? { note: note.join(" ") } : {}), ...withIgnored(ignored) };
  };
  const all = JSON.stringify(body(found.length, found.map(placesFound)));
  if (all.length <= max) return { content: all };
  const places = found.map(f => Math.min(1, placesFound(f)));
  const fit = fitWholeItems(slice => body(slice.length, places), found, max);
  if (fit === "none") return "budget_exhausted";
  const kept = found.slice(0, fit.kept);
  let chars = JSON.stringify(body(fit.kept, places)).length;
  fill: for (let shown = 1; kept.some(f => placesFound(f) > shown); shown += 1) {
    for (const [i, f] of kept.entries()) {
      if (placesFound(f) <= shown) continue;
      chars += JSON.stringify(f.matches![shown]).length + 1;
      if (chars > max) break fill;
      places[i] = shown + 1;
    }
  }
  return { content: JSON.stringify(body(fit.kept, places)) };
}

/** One page of text: sent whole or not at all. */
export function projectAttachment(s: AttachmentStructured, _args: { note_id?: string; upload_id?: string; space_item_id?: string; section_id?: string; offset?: number }, max: number, ignored: Ignored = []): ProjectedResult {
  return whole({ ...s, note: fileNote(s) }, max, ignored);
}

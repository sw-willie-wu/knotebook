/**
 * Four variants, each saying only what is true on its deployment: by `canRead` (`collab && editing` at registration) and
 * by whether an extractor is configured. Without one, files are found by name only and read_note_attachment isn't registered.
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  parseSearchQuery, SEARCH_GROUP_KINDS, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, SEARCH_QUERY_MAX, SEARCH_TERMS_MAX, SEARCH_TERMS_MODES, searchWordsOf, uploadServedName,
  type SearchGroupKind, type SearchQuery, type SearchTermsMode,
} from "@knotebook/shared";
import { errorLogFields } from "../../lib/redact-db-error.js";
import { noNul } from "../../notes/schemas.js";
import { SearchGateError } from "../../notes/search-gate.js";
import { decodePlacesCursor, encodePlacesCursor, SEARCH_PROBLEMS, searchGroups, searchPlaces, toPlaceDto, wordsFound, type PlaceCut } from "../../notes/search-groups.js";
import { placeWordsOf, type FoundFileRow, type FoundNoteRow, type NotesWithin, type PlaceRow } from "../../notes/search-groups-sql.js";
import type { FoundGroup } from "../../notes/tx/search-groups.js";
import { noteSummariesForModel, noteSummarySchema, type NoteSummaryForModel } from "../dto.js";
import { MCP_SEARCH_WIRE_BUDGET, MCP_SNIPPET_MAX, MCP_TEXT_MAX, escapedLength, truncateText } from "../limits.js";
import { toolError, toolResult } from "../tool-result.js";
import { countWithinWireBudget, wireCost } from "../wire-budget.js";
import type { McpToolCtx } from "../context.js";

type FileKind = Exclude<SearchGroupKind, "note">;

export function searchNotesDescription(canRead: boolean, hasExtractor: boolean): string {
  return (
    "Search the notes and files you can see: notes by title and text; their attachments, and library files that you can read as a member or that a note you can see references from its own space, by file name" +
    (hasExtractor ? " and extracted text. " : ". The text inside files is not searched. ") +
    "Case-insensitive and literal. One of the words is enough, unless some have a leading `+`: those must all be there, and the plain ones then only affect the order. " +
    "`\"exact phrase\"` is one word; `-word` must not be there; `+a OR b` needs either; `intitle:word` must be in the title or file name; `filetype:pdf` finds only such files. " +
    `A single character beside longer words only affects the order; if all are single characters, all must be there. Put spaces between CJK words. Up to ${SEARCH_TERMS_MAX} words. ` +
    "Best match first: more of the words, then a match in the title or file name, then more matching places, then the most recent. " +
    `Each result shows its first 3 places${hasExtractor ? "; for all of a file's, pass its `id` as `file_id`" : ""}. ` +
    (canRead ? `Read a note's place with read_note_section${hasExtractor ? ", a file's with read_note_attachment" : ""}. ` : hasExtractor ? "Read a file's place with read_note_attachment. " : "") +
    (canRead ? `Saved changes are usually searchable within seconds${hasExtractor ? " (a file's text once extracted)" : ""}, but right after an upgrade older notes may match by title only for a while.` : "")
  ).trimEnd();
}

const CURSOR_NEEDS_FILE_MESSAGE = "`cursor` only continues a search of one file: give the same `file_id` too.";
const CURSOR_INVALID_MESSAGE = "The cursor belongs to another search. Leave out `cursor` to start again from the file's first match.";
const FILE_NEEDS_WORD_MESSAGE = "With `file_id`, `query` needs a word to look for in the file's text; `intitle:`, `filetype:` and `-word` alone don't give one.";
const FILE_NOT_FOUND_MESSAGE = "No file with that id. It may not exist, or it may not be one you can see. Take `file_id` from `files` in a search_notes result.";
/** The ends of the messages about a search that wasn't finished or didn't run; AI chat puts something else there once searching again is no use. */
export const SEARCH_AGAIN = "Don't conclude that nothing was found: search again, with longer or more specific words if you can.";
export const SEARCH_FILE_AGAIN = "Don't conclude that nothing was found: send the same call again, or search it for longer or more specific words.";
export const SEARCH_LATER = "Wait a moment before searching again.";
export const SEARCH_RATE_LIMITED_MESSAGE = `Too many searches right now. ${SEARCH_LATER}`;
const FILE_UNFINISHED_MESSAGE = `This file was not fully searched. ${SEARCH_FILE_AGAIN}`;

const queryInput = z
  .string()
  .min(1)
  .max(SEARCH_QUERY_MAX)
  .refine(noNul)
  .describe("What to look for. Put text in double quotes when it starts with `-` or `+`, or has `|` or `OR` in it. `%` and `_` are not wildcards.");
const keywordsInput = z.enum(SEARCH_TERMS_MODES).optional().describe("`any` (default): as described above. `all`: every word must be there, as if each had a `+`.");
const limitInput = (what: string) =>
  z.number().int().min(1).max(SEARCH_LIMIT_MAX).optional().describe(`How many ${what} to return, 1 to ${SEARCH_LIMIT_MAX}. Defaults to ${SEARCH_LIMIT_DEFAULT}.`);

const namesOnlyInput = { query: queryInput, keywords: keywordsInput, limit: limitInput("results of each kind") };
const fileTextInput = {
  query: queryInput,
  keywords: keywordsInput,
  limit: limitInput("results of each kind, or places with `file_id`,"),
  file_id: z.string().uuid().optional().describe("List only the parts of this file (`id` from `files`) that have any of the words."),
  cursor: z.string().optional().describe("With `file_id`: `nextCursor` from the previous call, with the same `query` and `keywords`."),
};

export function searchNotesInputFor(hasExtractor: boolean): typeof fileTextInput {
  // Both fields the other one lacks are optional, so its arguments are of this type too.
  return hasExtractor ? fileTextInput : (namesOnlyInput as typeof fileTextInput);
}

export function searchNotesOutputFor(canRead: boolean, hasExtractor: boolean) {
  const place = (sectionId: string, label: string) => ({
    sectionId: z.string().describe(sectionId),
    label: z.string().max(MCP_TEXT_MAX).optional().describe(label),
    snippet: z.string().max(MCP_SNIPPET_MAX).describe("An excerpt near the first hit."),
  });
  const words = z.array(z.string()).optional().describe("With several words: the ones it has.");
  const notePlace = z.object(place(canRead ? "Pass to read_note_section." : "The section's id.", "The section's heading."));
  const filePlace = z.object({
    ...place("Pass to read_note_attachment as `section_id`.", "The part's label."),
    machineRecognized: z.literal(true).optional().describe("OCR; may contain errors."),
  });
  const file = {
    id: z.string().describe(hasExtractor ? "For read_note_attachment: `upload_id` of an `attachment`, `space_item_id` of a `library` file." : "The file's id."),
    source: z.enum(["attachment", "library"]),
    name: z.string().max(MCP_TEXT_MAX),
    noteId: z.string().optional().describe("The note it is attached to, or one that references the library file. Absent if you can read the file only as a member of its library."),
    words,
    ...(hasExtractor
      ? {
          places: z.number().int().optional().describe("How many parts have any of the words; absent if not counted."),
          matches: z.array(filePlace).describe("In reading order: the first 3, or up to `limit` with `file_id`."),
        }
      : {}),
  };
  return {
    notes: z
      .array(noteSummarySchema.extend({ words, places: z.number().int().describe("How many sections have any of the words."), matches: z.array(notePlace).describe("The first 3, in reading order.") }))
      .describe("Best match first."),
    files: z.array(z.object(file)).describe("Attachments, then library files, each best match first."),
    totals: z
      .object({ note: z.number().int().optional(), attachment: z.number().int().optional(), library: z.number().int().optional() })
      .optional()
      .describe("How many matched. If more than are listed, narrow the query: there is no next page. A kind that was not fully searched has no number."),
    incomplete: z.array(z.enum(SEARCH_GROUP_KINDS)).optional().describe("Kinds that were not fully searched; see `message`."),
    message: z.string().optional(),
    ...(hasExtractor ? { nextCursor: z.string().nullable().optional().describe("Only with `file_id`: pass it as `cursor` for more; `null` at the end.") } : {}),
  };
}

export interface PlaceForModel {
  sectionId: string;
  label?: string;
  snippet: string;
  machineRecognized?: true;
}
type NoteForModel = NoteSummaryForModel & { words?: string[]; places: number; matches: PlaceForModel[] };
interface FileForModel {
  id: string;
  source: FileKind;
  name: string;
  noteId?: string;
  words?: string[];
  places?: number;
  matches?: PlaceForModel[];
}
export type FoundForModel = { kind: "note"; item: NoteForModel; places: PlaceForModel[] } | { kind: FileKind; item: FileForModel; places: PlaceForModel[] };
type SearchRest = { totals: Partial<Record<SearchGroupKind, number>>; incomplete?: SearchGroupKind[]; message?: string };

/** The first of each group, then the second of each: whatever is cut from the end, no group is pushed out by another. */
export function inTurns<T>(groups: ReadonlyArray<readonly T[]>): T[] {
  const out: T[] = [];
  for (let i = 0; groups.some(g => i < g.length); i += 1) for (const g of groups) if (i < g.length) out.push(g[i]!);
  return out;
}

/** A query repeated as `words` on every result can alone exceed the budget. What is left out shows in `totals` and in each result's `places`. */
export function assembleSearchPayload(groups: readonly FoundForModel[][], rest: SearchRest, budget: number = MCP_SEARCH_WIRE_BUDGET) {
  const inTurn = inTurns(groups);
  const costs = inTurn.map(f => wireCost(f.item));
  const base = wireCost({ notes: [], files: [], ...rest });
  const kept = inTurn.slice(0, countWithinWireBudget(costs, base, budget));
  let total = base + kept.reduce((n, _, i) => n + costs[i]! + 2, 0);
  fill: for (const f of kept) {
    for (const p of f.places) {
      const cost = wireCost(p) + 2; // Two copies of the comma; an upper bound
      if (total + cost > budget) break fill;
      total += cost;
      f.item.matches!.push(p);
    }
  }
  const listed = new Set(kept);
  const all = groups.flat().filter(f => listed.has(f));
  return { notes: all.flatMap(f => (f.kind === "note" ? [f.item] : [])), files: all.flatMap(f => (f.kind === "note" ? [] : [f.item])), ...rest };
}

const ESCAPED_CUT: PlaceCut = { cost: escapedLength, label: text => truncateText(text).text };

function toPlace(kind: SearchGroupKind, p: PlaceRow, words: readonly string[]): PlaceForModel {
  const { sectionId, heading, part, snippet, machineRecognized } = toPlaceDto(kind, p, words, ESCAPED_CUT);
  const label = heading ?? part?.label;
  return { sectionId, ...(label === undefined ? {} : { label }), snippet, ...(machineRecognized === undefined ? {} : { machineRecognized }) };
}

function toFile(kind: FileKind, f: Pick<FoundFileRow, "id" | "file_name" | "mime" | "note_id">): FileForModel {
  return { id: f.id, source: kind, name: truncateText(uploadServedName(f.file_name, f.mime, f.id)).text, ...(f.note_id === null ? {} : { noteId: f.note_id }) };
}

const summariesOf = (ctx: McpToolCtx, rows: readonly FoundNoteRow[]): Promise<NoteSummaryForModel[]> =>
  noteSummariesForModel(
    ctx.db,
    rows.map(r => ({
      id: r.id, title: r.title, ownerHandle: r.owner_handle, groupId: r.group_id, groupName: r.group_name, slug: r.slug, role: r.role,
      updatedAt: new Date(r.updated_at), lastEditedAt: r.last_edited_at === null ? null : new Date(r.last_edited_at),
      lastEditedAgentLabel: r.last_edited_agent_label, editorHandle: r.editor_handle, viewerFolderId: r.viewer_folder_id,
    })),
  );

const NAMES: Record<SearchGroupKind, { all: string; text: string; files: string }> = {
  note: { all: "notes", text: "notes", files: "" },
  attachment: { all: "attachments", text: "text inside attachments", files: "attachments" },
  library: { all: "library files", text: "text inside library files", files: "library files" },
};

/** In the result itself, because a model doesn't always go back to the description of a field. `null`: that kind failed. */
export function unfinishedMessage(unfinished: ReadonlyArray<{ kind: SearchGroupKind; group: FoundGroup | null }>, excludesWords: boolean): string {
  const what = unfinished.map(u => (u.group?.namesOnly === true ? NAMES[u.kind].text : NAMES[u.kind].all)).join(", ");
  const byName = unfinished.filter(u => u.group?.namesOnly === true && u.group.rows.length > 0).map(u => NAMES[u.kind].files);
  return (
    `Not fully searched: ${what}. ` +
    (byName.length > 0 ? `The ${byName.join(" and ")} listed match by file name only. ${excludesWords ? "Excluded words were looked for in their names only. " : ""}` : "") +
    `There may be more matches than are listed. ${SEARCH_AGAIN}`
  );
}

export interface SearchNotesArgs {
  query: string;
  keywords?: SearchTermsMode;
  limit?: number;
  file_id?: string;
  cursor?: string;
}

/** Whether anything of this kind is within the limits; a kind with nothing is not searched. */
const isWithin = (kind: SearchGroupKind, within: NotesWithin | undefined): boolean => within === undefined || (kind === "library" ? within.itemIds : within.noteIds).length > 0;

/** The kinds a search of everything looks at. A note has no file type. */
export const searchedKinds = (query: SearchQuery, within: NotesWithin | undefined): SearchGroupKind[] =>
  SEARCH_GROUP_KINDS.filter(k => (k !== "note" || query.fileTypes.length === 0) && isWithin(k, within));

/**
 * `within`, `maxChars` and `signal` are only for AI chat; registration never passes them. `maxChars` is the length of the structured
 * result as JSON, without the mirrored text. Only the places of one file are cut to it, because only this function can make
 * their cursor, and at least one stays even when that is longer, so the caller checks the length.
 * Rejects once `signal` is aborted.
 */
export async function searchNotes(args: SearchNotesArgs, ctx: McpToolCtx, within?: NotesWithin, maxChars = Infinity, signal?: AbortSignal): Promise<CallToolResult> {
  const parsed = parseSearchQuery(args.query, { requireAll: args.keywords === "all" });
  if (!parsed.ok) return toolError("invalid_body", SEARCH_PROBLEMS[parsed.reason]);
  const limit = args.limit ?? SEARCH_LIMIT_DEFAULT;
  try {
    if (args.file_id !== undefined) return await searchOneFile(ctx, parsed.query, args.file_id.toLowerCase(), args.cursor, limit, within, maxChars, signal);
    if (args.cursor !== undefined) return toolError("invalid_body", CURSOR_NEEDS_FILE_MESSAGE);
    return await searchEverything(ctx, parsed.query, limit, within, signal);
  } catch (err) {
    // A search given up while it waited for its turn also ends in a SearchGateError, and that isn't a busy server.
    if (signal?.aborted === true) throw err;
    if (err instanceof SearchGateError) return toolError("too_many_requests", SEARCH_RATE_LIMITED_MESSAGE);
    throw err;
  }
}

async function searchEverything(ctx: McpToolCtx, query: SearchQuery, limit: number, within: NotesWithin | undefined, signal: AbortSignal | undefined): Promise<CallToolResult> {
  if (!ctx.limiters.search.consume(ctx.userId)) return toolError("too_many_requests", SEARCH_RATE_LIMITED_MESSAGE);
  const { gate, tuning, hooks } = ctx.search;
  const fileText = ctx.attachmentText !== null;
  const kinds = searchedKinds(query, within);
  const found = new Map<SearchGroupKind, FoundGroup | null>();
  await searchGroups(ctx.db, {
    scope: { userId: ctx.userId, tagIds: [], within }, query, kinds, limit, fileText, cursor: null, tuning, gate, signal, hooks,
    onGroup: (kind, group) => found.set(kind, group),
    onError: (kind, err) => ctx.log.error({ ...errorLogFields(err), kind }, "search_notes: search of one kind failed"),
  });

  const placeWords = placeWordsOf(query);
  const severalWords = searchWordsOf(query).length > 1;
  const groups: FoundForModel[][] = [];
  const totals: Partial<Record<SearchGroupKind, number>> = {};
  const unfinished: Array<{ kind: SearchGroupKind; group: FoundGroup | null }> = [];
  for (const kind of kinds) {
    const group = found.get(kind) ?? null;
    if (group === null || group.timedOut) unfinished.push({ kind, group });
    else totals[kind] = group.total;
    if (group === null) continue;
    const places = (id: string) => (group.placesOf.get(id) ?? []).map(p => toPlace(kind, p, placeWords));
    const words = (row: { word_indexes: number[] }) => (severalWords ? { words: wordsFound(query, row.word_indexes) } : {});
    if (kind === "note") {
      const rows = group.rows as FoundNoteRow[];
      const summaries = await summariesOf(ctx, rows);
      groups.push(rows.map((r, i) => ({ kind, item: { ...summaries[i]!, ...words(r), places: r.places, matches: [] }, places: places(r.id) })));
    } else {
      const counted = fileText && !group.timedOut;
      groups.push((group.rows as FoundFileRow[]).map(r => ({
        kind,
        item: { ...toFile(kind, { ...r, note_id: r.citing_note_id ?? r.note_id }), ...words(r), ...(counted ? { places: r.places } : {}), ...(fileText ? { matches: [] } : {}) },
        places: places(r.id),
      })));
    }
  }
  return toolResult(assembleSearchPayload(groups, { totals, ...(unfinished.length === 0 ? {} : { incomplete: unfinished.map(u => u.kind), message: unfinishedMessage(unfinished, query.excluded.length > 0) }) }));
}

async function searchOneFile(ctx: McpToolCtx, query: SearchQuery, id: string, cursor: string | undefined, limit: number, within: NotesWithin | undefined, maxChars: number, signal: AbortSignal | undefined): Promise<CallToolResult> {
  const words = placeWordsOf(query);
  if (words.length === 0) return toolError("invalid_body", FILE_NEEDS_WORD_MESSAGE);
  const key = { query, fileText: true };
  // The caller doesn't say which kind the file is; a cursor does.
  const kinds: Array<{ kind: FileKind; afterOrd: number | null }> = [];
  for (const kind of ["attachment", "library"] as const) {
    const afterOrd = cursor === undefined ? null : decodePlacesCursor(cursor, key, kind, id);
    if (cursor === undefined || afterOrd !== null) kinds.push({ kind, afterOrd });
  }
  if (kinds.length === 0) return toolError("invalid_body", CURSOR_INVALID_MESSAGE);
  if (!ctx.limiters.search.consume(ctx.userId)) return toolError("too_many_requests", SEARCH_RATE_LIMITED_MESSAGE);
  const { gate, tuning, hooks } = ctx.search;
  for (const { kind, afterOrd } of kinds.filter(k => isWithin(k.kind, within))) {
    const found = await searchPlaces(ctx.db, gate, { scope: { userId: ctx.userId, tagIds: [], within }, query, kind, id, limit, fileText: true, afterOrd, tuning, signal, hooks });
    if (found.kind === "not_found") continue;
    if (found.kind === "timed_out") return toolResult({ notes: [], files: [], incomplete: [kind], message: FILE_UNFINISHED_MESSAGE });
    const { doc, places, more } = found;
    const page = (matches: PlaceForModel[], last: PlaceRow | undefined) => ({
      notes: [],
      files: [{ ...toFile(kind, { ...doc, mime: doc.mime! }), matches }],
      nextCursor: last === undefined ? null : encodePlacesCursor(key, kind, id, last.ord),
    });
    const matches = places.map(p => toPlace(kind, p, words));
    const kept = countWithinWireBudget(matches.map(m => JSON.stringify(m).length), JSON.stringify(page([], places.at(-1))).length, maxChars);
    return toolResult(page(matches.slice(0, kept), more || kept < places.length ? places[kept - 1] : undefined));
  }
  return toolError("not_found", FILE_NOT_FOUND_MESSAGE);
}

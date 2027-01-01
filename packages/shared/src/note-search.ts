import type { NoteDto } from "./note-dto.js";

/** Query length in UTF-16 code units after trim (what zod `.max` counts); web uses these to decide when to send. */
export const SEARCH_QUERY_MAX = 200;
export const SEARCH_LIMIT_DEFAULT = 20;
export const SEARCH_LIMIT_MAX = 50;
export const SEARCH_TERMS_MAX = 8;

/** `all`: a note must contain every keyword (each in its title or body); `any`: at least one. */
export type SearchTermsMode = "all" | "any";
export const SEARCH_TERMS_MODES = ["all", "any"] as const satisfies readonly SearchTermsMode[];

/**
 * #399: splits a search query into keywords, the one rule MCP, REST and the web share.
 * - Whitespace (`\s`, which includes the ideographic space U+3000) separates keywords; there is no word segmentation, so
 *   CJK keywords must be separated by spaces to count separately.
 * - `"…"` is one keyword with its inner whitespace kept; a `"` also ends the keyword before it, and an unclosed `"` runs to
 *   the end. Blank phrases are dropped; a query of only quotes and whitespace is one literal keyword (the trimmed query),
 *   so `"` itself can still be searched for.
 * - Keywords repeated case-insensitively (`toLowerCase`) keep their first spelling only.
 * Returns `[]` when nothing is left, or `null` when there are more than `SEARCH_TERMS_MAX` keywords.
 * One keyword (including one quoted phrase) means the same literal match as before #399.
 */
export function parseSearchTerms(query: string): string[] | null {
  const out = splitSearchTerms(query);
  return out.length > SEARCH_TERMS_MAX ? null : out;
}

/** `parseSearchTerms` without the keyword limit: the web's title filter still applies when there are too many keywords to search note text. */
export function splitSearchTerms(query: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (term: string) => {
    if (term.trim() === "") return;
    const key = term.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(term);
  };
  let current = "";
  let inPhrase = false;
  for (const ch of query) {
    if (ch === '"') {
      push(current);
      current = "";
      inPhrase = !inPhrase;
    } else if (!inPhrase && /\s/u.test(ch)) {
      push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  push(current);
  if (out.length === 0 && query.trim() !== "") return [query.trim()];
  return out;
}

/** A match inside a file attached to the note; `sectionId` is the part id (`p3`, `s2`, `sh1`, `sec4`) and `heading` repeats `label`. */
export interface NoteSearchAttachmentDto {
  uploadId: string;
  name: string;
  kind: "page" | "slide" | "sheet" | "section";
  number: number;
  label?: string;
  machineRecognized?: true;
}

/** A library file the note references: a file-name match (`sectionId` `_refs`), or, with `kind`, a match in its text. */
export interface NoteSearchReferenceDto {
  itemId: string;
  name: string;
  /** Present only for a match in the file's text; then `sectionId` is the part id. */
  kind?: "page" | "slide" | "sheet" | "section";
  number?: number;
  label?: string;
  machineRecognized?: true;
}

/** `sectionId` becomes the `#b-<sectionId>` anchor (except `_top`), unless `attachment` or `reference` is set. */
export interface NoteSearchMatchDto {
  sectionId: string;
  heading: string;
  snippet: string;
  attachment?: NoteSearchAttachmentDto;
  reference?: NoteSearchReferenceDto;
  /** Only for a query with more than one keyword: the keywords this section contains, in query order. */
  matchedTerms?: string[];
}

export interface NoteSearchHitDto {
  note: NoteDto;
  matchedOn: "title" | "body" | "both";
  matches: NoteSearchMatchDto[];
  /** Only for a query with more than one keyword: the keywords this note contains (title or body), in query order. */
  matchedTerms?: string[];
}

export interface NoteSearchResultDto {
  hits: NoteSearchHitDto[];
  nextCursor: string | null;
}

/** Readers skip a kind they don't know. */
export type SearchGroupKind = "note" | "attachment" | "library";
export const SEARCH_GROUP_KINDS = ["note", "attachment", "library"] as const satisfies readonly SearchGroupKind[];
export const SEARCH_GROUP_LIMIT_DEFAULT = 10;
export const SEARCH_PLACES_LIMIT_DEFAULT = 20;

export type PartKind = "page" | "slide" | "sheet" | "section";

export interface SearchPlaceDto {
  /** In a note, the `#b-<sectionId>` anchor (except `_top`); in a file, the part id (`p3`, `s2`, `sh1`, `sec4`). */
  sectionId: string;
  /** Null in a file, and for text above a note's first heading. */
  heading: string | null;
  /** Only in a file. */
  part?: { kind: PartKind; number: number; label?: string };
  snippet: string;
  machineRecognized?: true;
}

export interface SearchFound {
  id: string;
  nameMatched: boolean;
  /**
   * The words of the search it has, as they were typed, those of `intitle:` included. A single character that isn't
   * needed is looked for only in the name and in the parts that hold another word.
   */
  words: string[];
  /** The first 3. */
  places: SearchPlaceDto[];
  placeCount: number;
  /** The `cursor` for the rest at `/api/search/places`; null when `places` has them all. */
  nextPlaces: string | null;
}

export type SearchSpaceDto = { kind: "personal" } | { kind: "group"; id: string; name: string };

export type SearchResultDto =
  | (SearchFound & { kind: "note"; note: NoteDto })
  | (SearchFound & { kind: "attachment"; name: string; mime: string; noteId: string; noteTitle: string; notePath: string })
  /** `space` for a member of the library the file is in; for anyone else `viaNote`, a note they can open that references it. */
  | (SearchFound & { kind: "library"; name: string; mime: string; space: SearchSpaceDto | null; viaNote: { id: string; title: string; path: string } | null });

export interface SearchGroupDto {
  kind: SearchGroupKind;
  /** How many were found in all; take it from the first page. */
  total: number;
  results: SearchResultDto[];
  nextCursor: string | null;
  /** The search is limited to file types, which a note doesn't have. */
  notApplicable?: true;
  /**
   * The text wasn't fully searched: `results` and `total` cover file names only (nothing at all for `note`). On a later page
   * with no `results`, `nextCursor` is the cursor that was sent, to try again with.
   */
  timedOut?: true;
  /** This kind alone couldn't be searched: `total` is no count, and `nextCursor` is the cursor that was sent. */
  failed?: true;
}

export interface SearchGroupsDto {
  groups: SearchGroupDto[];
  /** False on a site that doesn't read text out of files: files are found by name only. */
  fileText: boolean;
}

/**
 * One line of `/api/search/groups` as `application/x-ndjson`. The kinds come in any order, each once, when it is done, and
 * never changed by a later line: until then it is still being searched. The last line is `done`; without it the reply was
 * cut off, and the kinds that didn't arrive are unknown rather than empty. Readers skip a line they don't know.
 */
export type SearchGroupsLine = { group: SearchGroupDto } | { done: true; fileText: boolean };

export interface SearchPlacesDto {
  places: SearchPlaceDto[];
  nextCursor: string | null;
  /** `places` is empty; the same request can be sent again. */
  timedOut?: true;
}

export interface BacklinkDto {
  id: string;
  title: string;
  slug: string;
  ownerHandle: string | null;
  groupId: string | null;
}
